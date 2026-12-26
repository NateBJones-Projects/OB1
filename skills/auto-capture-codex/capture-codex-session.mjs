#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const CAPTURE_ROOT = process.env.OB_CAPTURE_ROOT
  ? path.resolve(process.env.OB_CAPTURE_ROOT)
  : SCRIPT_DIR;

const ENV_PATH = path.join(CAPTURE_ROOT, ".env.local");
const LOG_DIR = path.join(CAPTURE_ROOT, "logs");
const LOG_PATH = path.join(LOG_DIR, "ambient-capture.log");
const STATE_DIR = path.join(CAPTURE_ROOT, "state", "sessions");
const RETRY_QUEUE_DIR = path.join(CAPTURE_ROOT, "data", "capture-retry-queue");
const RETRY_DEAD_DIR = path.join(RETRY_QUEUE_DIR, "dead");

const MIN_USER_TURNS = Number(process.env.OB_CAPTURE_MIN_USER_TURNS || 3);
// The ingest endpoint embeds the text with text-embedding-3-small (~8191 token
// limit). Long sessions exceed it and the endpoint returns HTTP 500. Cap the
// payload well under the limit (~24k chars ≈ ~6k tokens) with margin for the
// denser token ratio of code/JSON transcripts.
const envMaxChars = Number(process.env.OB_CAPTURE_MAX_CHARS);
const MAX_INGEST_CHARS = envMaxChars >= 1000 && Number.isFinite(envMaxChars) ? envMaxChars : 24000;
// The wrappers Codex puts around context it generates.
const GENERATED_CONTEXT = /^\s*(?:<(environment_context|user_shell_command|turn_aborted|subagent_notification|codex_internal_context|goal_context|skill|hook_prompt|recommended_plugins)\b[\s\S]*<\/\1>|# AGENTS\.md instructions[\s\S]*<\/INSTRUCTIONS>)\s*$/;
// Tokens recognizable by prefix. The last two are JSON Web Tokens: a cut-off one,
// and a whole one, whose payload can be short and whose JSON can start with a blank.
const TOKEN_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|tskey-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /\b(?:github_pat_\w{20,}|glpat-[\w-]{20,}|sb_secret_[\w-]{20,}|sbp_\w{20,}|[rs]k_(?:live|test)_\w{16,}|AIza[\w-]{35})/,
  /(?<!\w|[\w-]-)eyJ[\w-]{10,500}\.eyJ[\w-]{10,}/,
  /(?<!\w|[\w-]-)e(?:y[JA]|w[o0k])[\w-]{10,500}\.e[\w-]{2,8000}\.[\w-]{20,}/,
];
// A password in a URL, such as postgresql://user:password@host. The lookahead skips
// placeholders (${VAR}, <password>, [YOUR-PASSWORD], ****), the local default
// "postgres", and a port with a query string, such as :3000?email=ann@example.com.
// Without the length limits, a long unbroken text can overflow the regex stack.
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:\/@"'`]{0,1000}:(?!(?:\$\{[^}@\s]{0,100}\}|\$\w{1,100}|<[^>@\s]{0,100}>|\[[^\]@\s]{0,100}\]|\{[^}@\s]{0,100}\}|\*+|x+|\.+|(?:your|my|db)?[-_]?(?:password|passwd|secret|postgres|example|changeme|redacted))@|\d{1,5}\?[\w.-]{1,100}=)[^\s\/"'`]{6,1000}@/i;
const IS_WORKER = process.argv[2] === "--worker";
const STARTED_AT = Date.now();
// The worker runs outside Codex's hook limit; ingest can take 10-30s.
const HARD_TIMEOUT_MS = IS_WORKER ? 5 * 60 * 1000 : 25000;
const RETRY_MAX_ATTEMPTS = 5;
const RETRY_BATCH_SIZE = 3;
// Must stay above the fetch timeout, so no other worker resends an entry whose
// request is still open. The environment variable can only shorten the fetch.
const RETRY_MIN_AGE_MS = 2 * 60 * 1000;
const MAX_FETCH_TIMEOUT_MS = 90000;
const envFetchTimeout = Number(process.env.FETCH_TIMEOUT_MS);
const FETCH_TIMEOUT_MS = envFetchTimeout >= 1
  ? Math.min(Math.floor(envFetchTimeout), MAX_FETCH_TIMEOUT_MS)
  : MAX_FETCH_TIMEOUT_MS;

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  setTimeout(() => {
    appendLog("unknown", "unknown", 0, "hard_timeout");
    process.exit(0);
  }, HARD_TIMEOUT_MS).unref();

  main().catch((error) => {
    appendLog("unknown", "unknown", 0, `error:main:${error?.name || "unknown"}`);
    process.exit(0);
  });
}

function textParts(content) {
  if (!Array.isArray(content)) return { text: "", unsupported: true };
  const parts = [];
  let unsupported = false;
  for (const item of content) {
    if (item && ["input_text", "output_text", "text"].includes(item.type) && typeof item.text === "string") {
      parts.push(item.text);
    } else {
      unsupported = true;
    }
  }
  return { text: parts.join("\n"), unsupported };
}

// Codex also stores context it generates (AGENTS.md, environment details, shell
// output) as user messages. Newer versions label each content item; for older
// ones, match the wrappers Codex puts around that text.
function withoutGeneratedContext(payload) {
  const content = Array.isArray(payload.content) ? payload.content : [];
  const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const labeled = Array.isArray(kinds) && kinds.length === content.length;
  return content.filter((item, i) => {
    const kind = labeled ? String(kinds[i] || "unknown") : "unknown";
    return kind === "unknown" ? !GENERATED_CONTEXT.test(item?.text || "") : kind.startsWith("user.");
  });
}

// This is a fail-closed guard for automatic external ingestion, not a secret
// sanitizer. Never log matching text or the value that triggered a match.
export function sensitivityReason(text, source = "message") {
  // JSON escaping hides secrets from the patterns: a key after \n or before \" no
  // longer looks like one. Screen the text with and without those escapes. Take
  // each run of backslashes whole and collapse blank runs, so that neither makes
  // screening slow enough to miss the hook limit.
  const raw = String(text || "").replace(/\s{2,}/g, " ");
  const unescaped = raw
    .replace(/\\+([^\\]?)/g, (run, next) => (next && "nrt".includes(next) ? " " : /["'\/]/.test(next) ? next : run))
    .replace(/\s{2,}/g, " ");
  return matchSecret(raw, source) || (unescaped === raw ? "" : matchSecret(unescaped, source));
}

function matchSecret(value, source) {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i.test(value)) return "private_key";
  if (/\botpauth:\/\//i.test(value)) return "otp_seed";
  if (TOKEN_PATTERNS.some((pattern) => pattern.test(value))) return "token_pattern";
  if (/[?&](?:key|token|access_token|api_key)=[A-Za-z0-9_-]{24,}/i.test(value)) return "credential_url";
  if (URL_PASSWORD.test(value)) return "credential_url";
  if (/(?:\b(?:password|passphrase|api[_ -]?key|access[_ -]?token|client[_ -]?secret|bot[_ -]?token|authorization|bearer)\b|\b[A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)\b)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{16,}/i.test(value)) return "credential_assignment";
  if (/\bauthorization\s*["'`]?\]?\s*[:=]\s*["'`]?(?:bearer|basic|token)\s+[\w./+=~-]{8,}/i.test(value)) return "credential_header";
  // In prose, only a value with a digit counts.
  if (/\b(?:bearer|basic)\s+(?=[a-z_./+=~-]{0,200}\d)[\w./+=~-]{16,}/i.test(value)) return "credential_header";
  // Headers such as x-api-key. Skip code that reads the value, such as process.env.KEY.
  if (/(?<!\w|[\w-]-)x-[a-z0-9-]{0,40}(?:token|key|secret|password)\s*["'`]?\]?\s*[:=]\s*["'`]?(?![a-z_$]+\.[a-z_$.]+(?![\w/+=~-]))[\w./+=~-]{16,}/i.test(value)) return "credential_header";
  if (source === "tool" && /\bbitwarden\b/i.test(value) && /\b(?:password|secret|vault|secure note|token)\b/i.test(value)) return "password_manager_output";
  return "";
}

export function parseCodexRollout(transcriptPath) {
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const legacyTurns = [];
  const currentTurns = [];
  let sessionMeta = {};
  let restrictedReason = "";
  let unsupportedUserContent = false;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;

    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (record.type === "session_meta") {
      sessionMeta = record.payload || {};
      continue;
    }

    const payload = record.payload || {};
    if (record.type === "response_item") {
      if (payload.type === "message" && ["user", "assistant"].includes(payload.role)) {
        const { text, unsupported } = textParts(payload.content);
        if (payload.role === "user" && unsupported) unsupportedUserContent = true;
        restrictedReason ||= sensitivityReason(text);
        const spoken = payload.role === "user" ? textParts(withoutGeneratedContext(payload)).text : text;
        if (spoken && (payload.role === "user" || !payload.phase || ["final", "final_answer"].includes(payload.phase))) {
          currentTurns.push({ role: payload.role, content: spoken, timestamp: record.timestamp || "" });
        }
      } else if (payload.type !== "message" && payload.type !== "reasoning") {
        // Browser/native UI output can contain unlabeled credentials. A
        // computer-use session is never eligible for ambient text ingestion.
        if (["function_call", "custom_tool_call"].includes(payload.type)
          && (/cua/i.test(String(payload.name || ""))
            || /\bcua\.|mcp__cua_repl|nodeRepl\.emitImage/.test(String(payload.arguments || payload.input || "")))) {
          restrictedReason ||= "computer_use_session";
        }
        restrictedReason ||= sensitivityReason(JSON.stringify(payload), "tool");
      }
      continue;
    }

    if (record.type !== "event_msg") continue;
    if (payload.type === "user_message" && (payload.images?.length || payload.local_images?.length)) {
      unsupportedUserContent = true;
    }
    if (payload.type === "user_message" && payload.message) {
      const content = String(payload.message);
      restrictedReason ||= sensitivityReason(content);
      legacyTurns.push({ role: "user", content, timestamp: record.timestamp || "" });
    } else if (payload.type === "agent_message" && payload.message) {
      const content = String(payload.message);
      restrictedReason ||= sensitivityReason(content);
      if (!payload.phase || ["final", "final_answer"].includes(payload.phase)) {
        legacyTurns.push({ role: "assistant", content, timestamp: record.timestamp || "" });
      }
    } else if (!["token_count", "item_completed", "task_started", "task_complete"].includes(payload.type)) {
      restrictedReason ||= sensitivityReason(JSON.stringify(payload), "tool");
    }
  }

  // Some Codex versions emit both formats for the same message. Prefer the
  // newer response_item stream rather than ingesting duplicate turns.
  const turns = currentTurns.length ? currentTurns : legacyTurns;
  const sessionId = String(sessionMeta.session_id || sessionMeta.id || "unknown");
  const cwd = String(sessionMeta.cwd || "");
  const createdAt = String(sessionMeta.timestamp || "");
  const userTurns = turns.filter((turn) => turn.role === "user").length;

  return {
    sourceType: "codex_rollout",
    transcriptPath,
    sessionId,
    cwd,
    createdAt,
    model: sessionMeta.model || "",
    cliVersion: sessionMeta.cli_version || "",
    turns,
    userTurns,
    restrictedReason,
    unsupportedUserContent,
  };
}

export function formatTranscript(parsed, projectName = projectNameFromCwd(parsed.cwd)) {
  const header = [
    "Codex Session Transcript",
    `Project: ${projectName || "unknown"}`,
    `Session: ${parsed.sessionId || "unknown"}`,
    `Source: codex_rollout`,
    `Date: ${parsed.createdAt || new Date().toISOString()}`,
    `Turns: ${parsed.userTurns || 0}`,
    "---",
  ].join("\n");

  let body = parsed.turns
    .filter((turn) => turn.content && turn.content.trim())
    .map((turn) => {
      const label = turn.phase && turn.role === "assistant"
        ? `${turn.role}:${turn.phase}`
        : turn.role;
      return `[${label}]\n${escapeThoughtContent(turn.content)}`;
    })
    .join("\n\n");

  // Keep the whole payload under the embedding token limit. Preserve the start
  // and end of the session (how it opened and concluded) and drop the middle.
  const budget = MAX_INGEST_CHARS - header.length - 40; // 40 ≈ wrapper tags/newlines
  body = truncateMiddle(body, budget);

  return `${header}\n\n<thought_content>\n${body}\n</thought_content>`;
}

function truncateMiddle(text, budget) {
  if (!Number.isFinite(budget) || budget <= 0 || text.length <= budget) return text;
  const marker = "\n\n[... transcript truncated to fit capture size limit ...]\n\n";
  const keep = budget - marker.length;
  if (keep <= 0) return text.slice(0, budget);
  const headLen = Math.floor(keep * 0.6);
  const tailLen = keep - headLen;
  return text.slice(0, headLen) + marker + text.slice(text.length - tailLen);
}

async function main() {
  if (IS_WORKER) {
    await runWorker(process.argv[3]);
    return;
  }

  const input = await readStdinJson();
  if (input.hook_event_name !== "SessionEnd") {
    appendLog(input.session_id || "unknown", projectNameFromCwd(input.cwd), 0, `skipped:event_${input.hook_event_name}`);
    return;
  }
  const queuedFile = queueSession(input);

  // Every session end retries what earlier workers could not send.
  if ((queuedFile || dueEntries().length) && !(await startWorker(queuedFile))) {
    appendLog(input.session_id || "unknown", projectNameFromCwd(input.cwd), 0, "error:worker_not_started");
  }
}

// Screen the session and save it to the queue. Returns the queue file name, or
// "" if there is nothing to send.
function queueSession(input) {
  const transcriptPath = resolveTranscriptPath(input);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    appendLog(input.session_id || "unknown", projectNameFromCwd(input.cwd), 0, "skipped:no_transcript");
    return "";
  }

  const parsed = parseCodexRollout(transcriptPath);
  const sessionId = input.session_id || parsed.sessionId;
  const projectName = projectNameFromCwd(input.cwd || parsed.cwd);

  const reason = rejectReason(parsed, sessionId);
  if (reason) {
    appendLog(sessionId, projectName, parsed.userTurns, `skipped:${reason}`);
    return "";
  }

  if (readSessionState(sessionId)?.captured_at) {
    appendLog(sessionId, projectName, parsed.userTurns, "skipped:already_captured");
    return "";
  }

  writeSessionState(sessionId, {
    session_id: sessionId,
    turn_id: "session_end",
    transcript_path: transcriptPath,
    cwd: input.cwd || parsed.cwd || "",
    project_name: projectName,
    updated_at: new Date().toISOString(),
  });

  // Queue before starting the worker, so a worker that dies loses nothing. The
  // entry points to the transcript instead of holding a copy of its text.
  ensureDirs();
  const file = `${Date.now()}-${safeName(sessionId)}.json`;
  writeEntry(path.join(RETRY_QUEUE_DIR, file), {
    session_id: sessionId,
    project_name: projectName,
    transcript_path: transcriptPath,
    queued_at: new Date().toISOString(),
    attempt_count: 0,
  });
  appendLog(sessionId, projectName, parsed.userTurns, "scheduled:session_end");
  return file;
}

function rejectReason(parsed, sessionId) {
  if (parsed.restrictedReason) return parsed.restrictedReason;
  if (parsed.unsupportedUserContent) return "unsupported_user_content";
  if (parsed.sessionId !== sessionId) return "transcript_changed";
  if (parsed.userTurns < MIN_USER_TURNS) return "too_short";
  return "";
}

function buildPayload(parsed, projectName, sessionId) {
  return {
    text: formatTranscript(parsed, projectName),
    source_label: `codex:${projectName}`,
    source_type: "codex_ambient",
    auto_execute: true,
    import_key: `codex:${sessionId}`,
  };
}

// SessionEnd has a 3-second hook limit, so a detached worker does the sending.
// It runs from CAPTURE_ROOT because the session's folder may already be gone.
function startWorker(queuedFile) {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [SCRIPT_PATH, "--worker", queuedFile], {
        cwd: CAPTURE_ROOT,
        // Orca appears to kill detached workers carrying this mark when a session
        // ends. Drop it so the send can finish; the worker has its own time limit.
        env: { ...process.env, ORCA_PROVIDER_TREE: undefined, OB_CAPTURE_ROOT: CAPTURE_ROOT },
        detached: true,
        stdio: "ignore",
      });
      child.once("spawn", () => { child.unref(); resolve(true); });
      child.once("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

// Entries old enough that no other worker can still be sending them.
function dueEntries() {
  try {
    return fs.readdirSync(RETRY_QUEUE_DIR)
      .filter((file) => file.endsWith(".json") && !(Date.now() - parseInt(file, 10) < RETRY_MIN_AGE_MS))
      .sort();
  } catch {
    return [];
  }
}

// Send this session first, then a few older entries. The start, sending and
// exit lines show where a worker stopped if it is killed.
async function runWorker(queuedFile) {
  const label = `worker_${process.pid}`;
  appendLog(label, "worker", 0, "worker:started");
  process.on("exit", (code) => appendLog(label, "worker", 0, `worker:exit_${code}`));
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      appendLog(label, "worker", 0, `worker:${signal}`);
      process.exit(1);
    });
  }

  const env = loadEnv();
  const supabaseUrl = env.SUPABASE_URL || process.env.SUPABASE_URL;
  const mcpKey = env.MCP_ACCESS_KEY || process.env.MCP_ACCESS_KEY;
  if (!supabaseUrl || !mcpKey) {
    appendLog(label, "worker", 0, "error:missing_env");
    return;
  }

  const files = [...(queuedFile ? [queuedFile] : []), ...dueEntries().slice(0, RETRY_BATCH_SIZE)];
  for (const file of files) {
    if (outOfTime()) return;
    await sendEntry(file, supabaseUrl, mcpKey);
  }
}

// Never start a send that the hard timeout could cut off.
function outOfTime() {
  return Date.now() - STARTED_AT + FETCH_TIMEOUT_MS + 1000 > HARD_TIMEOUT_MS;
}

async function sendEntry(file, supabaseUrl, mcpKey) {
  // Claim the entry by renaming it with a new timestamp: only one worker can
  // win, and if it is killed the entry becomes due again later. Earlier claims'
  // prefixes are dropped so the name can't outgrow the filesystem's limit.
  const original = file.replace(/^(?:\d{13}-\d+-)+(?=\d{13}-)/, "");
  const claimed = `${Date.now()}-${process.pid}-${original}`;
  const filePath = path.join(RETRY_QUEUE_DIR, claimed);
  try {
    fs.renameSync(path.join(RETRY_QUEUE_DIR, file), filePath);
  } catch {
    return; // another worker took it
  }
  const drop = () => fs.rmSync(filePath, { force: true });
  const bury = () => fs.renameSync(filePath, path.join(RETRY_DEAD_DIR, claimed));
  // Keep the entry for a later worker, up to RETRY_MAX_ATTEMPTS.
  const failed = (step, error) => {
    entry.attempt_count = Number(entry.attempt_count || 0) + 1;
    entry.error = error?.name || "unknown";
    writeEntry(filePath, entry);
    if (entry.attempt_count >= RETRY_MAX_ATTEMPTS) bury();
    // Log only fixed codes such as HTTP_500 or EPERM, never message text.
    const code = [error?.message, error?.code, error?.cause?.code].find((value) => /^(?:HTTP_\d+|E[A-Z]{2,20}|UND_ERR_[A-Z_]+)$/.test(String(value || "")));
    const detail = code || entry.error;
    appendLog(sessionId, projectName, userTurns, `error:${step}:${detail}:attempt_${entry.attempt_count}`);
  };

  let entry;
  try {
    entry = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    bury();
    appendLog("unknown", "unknown", 0, "error:unreadable_queue_entry");
    return;
  }

  const sessionId = entry?.session_id || "unknown";
  const projectName = entry?.project_name || "unknown";
  let userTurns = 0;

  // Without a session and transcript, the entry can't be screened again.
  if (!entry?.session_id || !entry.transcript_path) {
    bury();
    appendLog(sessionId, projectName, 0, "skipped:invalid_queue_entry");
    return;
  }
  // Only a confirmed missing file counts as missing. After any other error the
  // entry stays queued.
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(statePath(sessionId), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      failed("state", error);
      return;
    }
  }
  if (state?.captured_at) {
    drop();
    appendLog(sessionId, projectName, 0, "skipped:already_captured");
    return;
  }

  // Re-read the transcript and reject newly sensitive content before POST. A
  // session that can no longer be checked is never sent.
  let parsed;
  try {
    parsed = parseCodexRollout(entry.transcript_path);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      failed("read", error);
      return;
    }
  }
  if (!parsed) {
    drop();
    appendLog(sessionId, projectName, 0, "skipped:transcript_gone");
    return;
  }
  userTurns = parsed.userTurns;
  const payload = buildPayload(parsed, projectName, sessionId);
  const reason = rejectReason(parsed, sessionId) || sensitivityReason(payload.text);
  if (reason) {
    drop();
    appendLog(sessionId, projectName, userTurns, `skipped:${reason}`);
    return;
  }
  if (outOfTime()) return;

  appendLog(sessionId, projectName, userTurns, "sending");
  try {
    const result = await postIngest(supabaseUrl, mcpKey, payload);
    // A gateway without ingestion jobs returns job_id 0 and the thought's ID.
    const captureId = result?.job_id || result?.thought_id || result?.id || "unknown";
    writeSessionState(sessionId, {
      ...state,
      session_id: sessionId,
      captured_at: new Date().toISOString(),
      captured_turn_id: "session_end",
      thought_id: captureId,
      user_turns: userTurns,
    });
    drop();
    appendLog(sessionId, projectName, userTurns, `captured:${safeName(captureId)}`);
  } catch (error) {
    failed("fetch", error);
  }
}

async function postIngest(supabaseUrl, mcpKey, payload) {
  // The signal also covers reading the body, so a stalled response can't hold
  // the worker past the timeout.
  const response = await fetch(`${supabaseUrl.replace(/\/$/, "")}/functions/v1/open-brain-rest/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-brain-key": mcpKey },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP_${response.status}`);
  // A reply that isn't JSON still means success; one that never finishes doesn't.
  const body = await response.text();
  try {
    return JSON.parse(body) || {};
  } catch {
    return {};
  }
}

// Write then rename, so a killed process never leaves a partial entry.
function writeEntry(filePath, entry) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");

// A hook must never infer a different conversation from cwd alone. Use the
// supplied path or an exact session-id filename match, and verify metadata.
export function resolveTranscriptPath(input) {
  if (input.transcript_path) {
    const candidate = path.resolve(String(input.transcript_path));
    if (isValidRollout(candidate, input)) return candidate;
  }
  if (input.session_id) {
    const byId = findRolloutBySessionId(String(input.session_id));
    if (byId && isValidRollout(byId, input)) return byId;
  }
  return "";
}

function listRolloutFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) out.push(full);
    }
  };
  walk(CODEX_SESSIONS_DIR);
  return out;
}

function findRolloutBySessionId(sessionId) {
  const matches = listRolloutFiles().filter((file) => path.basename(file).endsWith(`-${sessionId}.jsonl`));
  if (!matches.length) return "";
  return matches.sort((a, b) => statMtime(b) - statMtime(a))[0];
}

function isValidRollout(candidate, input) {
  try {
    if (!fs.existsSync(candidate)) return false;
    const parsed = parseCodexRollout(candidate);
    return parsed.sessionId !== "unknown"
      && (!input.session_id || parsed.sessionId === String(input.session_id))
      && (!input.cwd || !parsed.cwd || path.resolve(parsed.cwd) === path.resolve(String(input.cwd)));
  } catch {
    return false;
  }
}

function statMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function loadEnv() {
  try {
    const vars = {};
    for (const line of fs.readFileSync(ENV_PATH, "utf8").split("\n")) {
      const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.+?)\s*$/);
      if (match) vars[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
    return vars;
  } catch {
    return {};
  }
}

function appendLog(sessionId, projectName, turns, disposition) {
  ensureDirs();
  const line = `${new Date().toISOString()} session=${sessionId || "unknown"} project=${projectName || "unknown"} turns=${turns || 0} disposition=${disposition}\n`;
  fs.appendFileSync(LOG_PATH, line, { mode: 0o600 });
  fs.chmodSync(LOG_PATH, 0o600);
}

function readSessionState(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(statePath(sessionId), "utf8"));
  } catch {
    return null;
  }
}

function writeSessionState(sessionId, state) {
  ensureDirs();
  const file = statePath(sessionId);
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function statePath(sessionId) {
  return path.join(STATE_DIR, `${safeName(sessionId)}.json`);
}

function ensureDirs() {
  for (const dir of [LOG_DIR, path.dirname(STATE_DIR), STATE_DIR, path.dirname(RETRY_QUEUE_DIR), RETRY_QUEUE_DIR, RETRY_DEAD_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

function escapeThoughtContent(text) {
  return String(text)
    .replace(/<thought_content>/gi, "<thought_content_escaped>")
    .replace(/<\/thought_content>/gi, "</thought_content_escaped>");
}

function projectNameFromCwd(cwd) {
  return cwd ? path.basename(cwd) : "unknown";
}

function safeName(value) {
  return String(value).replace(/[^a-zA-Z0-9_.-]/g, "_");
}
