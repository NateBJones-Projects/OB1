#!/usr/bin/env node
/**
 * Open Brain — Grok SessionEnd Capture Hook
 *
 * Grok adapter for the auto-capture skill. Reads Grok's
 * chat_history.jsonl at session end and POSTs formatted transcripts to the
 * Open Brain REST ingest endpoint.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import os from "os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Grok's exit waits at most 10 seconds for SessionEnd hooks, whatever their
// "timeout" says, but ingest takes 10-30s. So the hook only starts a detached
// worker (this same file with WORKER_FLAG) and exits; the worker does
// everything else. The limits below apply to the worker.
const WORKER_FLAG = "--worker";
const IS_WORKER = process.argv.includes(WORKER_FLAG);
const HARD_TIMEOUT_MS = 5 * 60 * 1000;
const STARTED_AT = Date.now();
const MIN_USER_TURNS = 3;
// Cap the ingest payload under the embedding model's ~8191-token limit
// (text-embedding-3-small). Long sessions otherwise make /ingest return HTTP 500.
const MAX_INGEST_CHARS = Number(process.env.OB_CAPTURE_MAX_CHARS) || 24000;
const RETRY_MAX_ATTEMPTS = 5;
const RETRY_BATCH_SIZE = 3;
// Leave fresh entries alone: their original request may still be running on
// the server (ingest takes 10-30s), and another session may own them.
const RETRY_MIN_AGE_MS = 2 * 60 * 1000;
// Per-request fetch timeout. Must be less than HARD_TIMEOUT_MS so an
// abandoned fetch surfaces as TimeoutError, and less than RETRY_MIN_AGE_MS so
// no other worker resends an entry whose request is still open. The
// environment variable can only shorten it.
const MAX_FETCH_TIMEOUT_MS = 90000;
const envFetchTimeout = Number(process.env.FETCH_TIMEOUT_MS);
const FETCH_TIMEOUT_MS = envFetchTimeout >= 1
  ? Math.min(Math.floor(envFetchTimeout), MAX_FETCH_TIMEOUT_MS)
  : MAX_FETCH_TIMEOUT_MS;

// Ignore a relative GROK_HOME: it would resolve inside the session's repository.
const GROK_HOME = path.isAbsolute(process.env.GROK_HOME || "")
  ? process.env.GROK_HOME
  : path.join(os.homedir(), ".grok");
const LOG_DIR = path.join(GROK_HOME, "logs");
const LOG_PATH = path.join(LOG_DIR, "ambient-capture-grok.log");
const RETRY_QUEUE_DIR = path.join(GROK_HOME, "data", "capture-retry-queue");
const RETRY_DEAD_DIR = path.join(RETRY_QUEUE_DIR, "dead");

setTimeout(() => {
  appendLog("unknown", "unknown", 0, `hard_timeout_${HARD_TIMEOUT_MS}ms`);
  process.exit(0);
}, HARD_TIMEOUT_MS);

function loadEnv(envPath) {
  try {
    const text = fs.readFileSync(envPath, "utf8");
    const vars = {};
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.+?)\s*$/);
      if (match) vars[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
    return vars;
  } catch {
    return {};
  }
}

function appendLog(sessionId, projectName, turns, disposition) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const line = `${new Date().toISOString()} session=${sessionId} project=${projectName} turns=${turns} disposition=${disposition}\n`;
    fs.appendFileSync(LOG_PATH, line);
  } catch {
    // non-fatal
  }
}

function encodeCwd(cwd) {
  return encodeURIComponent(cwd);
}

function findChatHistoryPath(sessionId, cwd) {
  if (!sessionId) return null;

  const candidates = [];
  if (cwd) {
    candidates.push(
      path.join(GROK_HOME, "sessions", encodeCwd(cwd), sessionId, "chat_history.jsonl")
    );
  }

  const sessionsRoot = path.join(GROK_HOME, "sessions");
  try {
    for (const group of fs.readdirSync(sessionsRoot)) {
      const candidate = path.join(sessionsRoot, group, sessionId, "chat_history.jsonl");
      candidates.push(candidate);
    }
  } catch {
    // ignore
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function extractGrokUserText(msg) {
  const parts = Array.isArray(msg.content) ? msg.content : [];
  const text = parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();

  if (!text) return null;

  // Two plain searches: one pattern for both tags can run for minutes on odd text.
  const open = text.search(/<user_query>/i);
  const query = open < 0 ? "" : text.slice(open + "<user_query>".length);
  const close = query.search(/<\/user_query>/i);
  if (close >= 0) return query.slice(0, close).trim() || null;

  if (text.includes("<user_info>") || text.includes("<git_status>")) return null;
  if (text.startsWith("<system-reminder>")) return null;

  return text;
}

function parseGrokChatHistory(chatHistoryPath, sessionId) {
  const raw = fs.readFileSync(chatHistoryPath, "utf8");
  const turns = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }

    if (msg.type === "user") {
      const text = extractGrokUserText(msg);
      if (text) turns.push({ role: "human", content: text });
    } else if (msg.type === "assistant") {
      const content = typeof msg.content === "string" ? msg.content.trim() : "";
      if (content) turns.push({ role: "assistant", content });
    }
  }

  const userTurns = turns.filter((t) => t.role === "human").length;
  return { sessionId: sessionId || "unknown", turns, userTurns };
}

function escapeThoughtContent(text) {
  return text
    .replace(/<thought_content>/gi, "<thought_content_escaped>")
    .replace(/<\/thought_content>/gi, "</thought_content_escaped>");
}

function formatTranscript(parsed, projectName) {
  const header = [
    "Grok Session Transcript",
    `Project: ${projectName}`,
    `Date: ${new Date().toISOString()}`,
    `Turns: ${parsed.userTurns}`,
    "---",
  ].join("\n");

  let body = parsed.turns
    .map((t) => `[${t.role}]\n${escapeThoughtContent(t.content)}`)
    .join("\n\n");

  // Keep the payload under the embedding token limit: preserve the start and
  // end of the session, drop the middle.
  body = truncateMiddle(body, MAX_INGEST_CHARS - header.length - 40);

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

function buildImportKey(sessionId, formattedText) {
  const hash = crypto.createHash("sha256").update(formattedText).digest("hex").slice(0, 8);
  return `grok:${sessionId}:${hash}`;
}

// The signal also covers reading the body, so a stalled response can't hold
// the worker past the timeout.
function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
}

function isRetryableStatus(status) {
  return status >= 500 || status === 429;
}

function ensureRetryDirs() {
  fs.mkdirSync(RETRY_QUEUE_DIR, { recursive: true });
  fs.mkdirSync(RETRY_DEAD_DIR, { recursive: true });
}

// Write then rename, so a killed hook never leaves a partial queue entry.
function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function saveToRetryQueue(payload, error, sessionId) {
  try {
    ensureRetryDirs();
    const safeSid = (sessionId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `${Date.now()}-${safeSid}.json`;
    const entry = {
      ...payload,
      failed_at: new Date().toISOString(),
      error: String(error),
      attempt_count: 1,
    };
    const filePath = path.join(RETRY_QUEUE_DIR, filename);
    writeJsonAtomic(filePath, entry);
    return filePath;
  } catch (err) {
    console.error(`[retry-queue] Failed to save: ${err.message}`);
    return null;
  }
}

async function processRetryQueue(ingestUrl, mcpKey) {
  let files;
  try {
    ensureRetryDirs();
    files = fs.readdirSync(RETRY_QUEUE_DIR).filter(f => f.endsWith(".json"));
  } catch {
    return;
  }

  if (files.length === 0) return;

  files.sort();
  // Filenames start with the epoch-ms time they were queued.
  const batch = files
    .filter(f => !(Date.now() - parseInt(f, 10) < RETRY_MIN_AGE_MS))
    .slice(0, RETRY_BATCH_SIZE);

  for (const file of batch) {
    // Never start a retry that the hard timeout could cut off.
    if (Date.now() - STARTED_AT + FETCH_TIMEOUT_MS + 1000 > HARD_TIMEOUT_MS) return;
    // Claim the entry by renaming it with a new timestamp. Only one hook can
    // win the rename, and the new age keeps others away while we send. If we
    // are killed, the entry is still queued and becomes eligible again later.
    // Keeping the original name (unique in this folder) rules out collisions.
    // Drop earlier claims' prefixes first, so the name can't outgrow the
    // filesystem's limit and strand the entry.
    const original = file.replace(/^(?:\d{13}-\d+-)+(?=\d{13}-)/, "");
    const claimed = `${Date.now()}-${process.pid}-${original}`;
    const filePath = path.join(RETRY_QUEUE_DIR, claimed);
    try {
      fs.renameSync(path.join(RETRY_QUEUE_DIR, file), filePath);
    } catch {
      continue; // another hook took it
    }
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      fs.renameSync(filePath, path.join(RETRY_DEAD_DIR, claimed));
      continue;
    }

    try {
      const response = await fetchWithTimeout(ingestUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-brain-key": mcpKey },
        body: JSON.stringify({
          text: entry.text,
          source_label: entry.source_label,
          source_type: entry.source_type,
          auto_execute: entry.auto_execute ?? true,
          // Forward the same import_key the main POST used, so a retry that
          // races with a belated success from the original request is
          // de-duped by the ingest endpoint instead of creating a second
          // thought. Entries written before this field existed simply omit it.
          ...(entry.import_key ? { import_key: entry.import_key } : {}),
        }),
      });

      if (response.ok) {
        fs.rmSync(filePath, { force: true });
      } else if (isRetryableStatus(response.status)) {
        throw new Error(`HTTP ${response.status}`);
      } else {
        // 4xx = permanent. Move to dead/ without burning remaining attempts.
        entry.attempt_count = (entry.attempt_count || 1) + 1;
        entry.error = `HTTP ${response.status} (permanent)`;
        writeJsonAtomic(filePath, entry);
        fs.renameSync(filePath, path.join(RETRY_DEAD_DIR, claimed));
      }
    } catch (err) {
      entry.attempt_count = (entry.attempt_count || 1) + 1;
      entry.error = String(err);

      if (entry.attempt_count >= RETRY_MAX_ATTEMPTS) {
        writeJsonAtomic(filePath, entry);
        fs.renameSync(filePath, path.join(RETRY_DEAD_DIR, claimed));
      } else {
        writeJsonAtomic(filePath, entry);
      }
    }
  }
}

// Read credentials only from GROK_HOME or the process environment. A
// repository's own .env.local must never be able to change SUPABASE_URL and
// so receive the access key and the transcript.
function ingestTarget() {
  const env = loadEnv(path.join(GROK_HOME, ".env.local"));
  const supabaseUrl = env.SUPABASE_URL || process.env.SUPABASE_URL;
  return {
    ingestUrl: supabaseUrl ? `${supabaseUrl}/functions/v1/open-brain-rest/ingest` : null,
    mcpKey: env.MCP_ACCESS_KEY || process.env.MCP_ACCESS_KEY,
  };
}

// Start the worker in its own session, so ending Grok or closing the
// terminal can't stop it. Resolves false if it could not be started.
function startWorker(input) {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), WORKER_FLAG], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        // Orca appears to kill detached workers carrying this mark when a session
        // ends. Drop it so the send can finish; the worker has its own time limit.
        env: { ...process.env, ORCA_PROVIDER_TREE: undefined, OB_CAPTURE_INPUT: JSON.stringify(input) },
      });
      child.once("spawn", () => { child.unref(); resolve(true); });
      child.once("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

async function main() {
  let input;
  try {
    if (IS_WORKER) {
      input = JSON.parse(process.env.OB_CAPTURE_INPUT);
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
  } catch (err) {
    appendLog("unknown", "unknown", 0, `error:input_parse:${err.message}`);
    process.exit(0);
  }

  if (!IS_WORKER) {
    if (await startWorker(input)) process.exit(0);
    // Otherwise carry on here, but only queue the session: sending could hold
    // up Grok's exit. A later session end sends it.
    appendLog(input?.sessionId || input?.session_id || "unknown", "unknown", 0, "error:worker_not_started");
  }

  const sessionId =
    input.sessionId || input.session_id || process.env.GROK_SESSION_ID || "unknown";
  const cwd =
    input.cwd || input.workspaceRoot || process.env.GROK_WORKSPACE_ROOT || "";
  const reason = input.reason || input.sessionEndReason || "";
  const projectName = cwd ? path.basename(cwd) : "unknown";

  if (reason === "clear" || reason === "resume") {
    appendLog(sessionId, projectName, 0, `skipped:reason_${reason}`);
    process.exit(0);
  }

  const chatHistoryPath = findChatHistoryPath(sessionId, cwd);
  if (!chatHistoryPath) {
    appendLog(sessionId, projectName, 0, "skipped:no_chat_history");
    process.exit(0);
  }

  let parsed;
  try {
    parsed = parseGrokChatHistory(chatHistoryPath, sessionId);
  } catch (err) {
    appendLog(sessionId, projectName, 0, `error:parse:${err.message}`);
    process.exit(0);
  }

  if (parsed.userTurns < MIN_USER_TURNS) {
    appendLog(parsed.sessionId, projectName, parsed.userTurns, "skipped:too_short");
    // Short sessions are the common case, so let them drain the queue too.
    const { ingestUrl, mcpKey } = ingestTarget();
    if (IS_WORKER && ingestUrl && mcpKey) await processRetryQueue(ingestUrl, mcpKey);
    process.exit(0);
  }

  const formattedText = formatTranscript(parsed, projectName);
  const importKey = buildImportKey(parsed.sessionId, formattedText);

  const { ingestUrl, mcpKey } = ingestTarget();
  if (!ingestUrl || !mcpKey) {
    appendLog(parsed.sessionId, projectName, parsed.userTurns, "error:missing_env");
    process.exit(0);
  }

  const payload = {
    text: formattedText,
    source_label: `grok:${projectName}`,
    source_type: "grok_ambient",
    auto_execute: true,
    import_key: importKey,
  };

  // Queue first, so a hook killed mid-request never loses the session.
  const queued = saveToRetryQueue(payload, "in flight", parsed.sessionId);
  if (!IS_WORKER) {
    appendLog(parsed.sessionId, projectName, parsed.userTurns,
      queued ? "queued:worker_not_started" : "error:not_queued");
    process.exit(0);
  }
  const dequeue = () => { if (queued) fs.rmSync(queued, { force: true }); };

  try {
    const response = await fetchWithTimeout(ingestUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-brain-key": mcpKey },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      dequeue();
      const result = await response.json().catch(() => ({}));
      appendLog(parsed.sessionId, projectName, parsed.userTurns,
        `captured:job_${result?.job_id ?? "unknown"}`);
    } else if (isRetryableStatus(response.status)) {
      const body = await response.text().catch(() => "");
      appendLog(parsed.sessionId, projectName, parsed.userTurns,
        `error:http_${response.status}:${body.slice(0, 100)}`);
    } else {
      // 4xx = permanent client error. Do not retry — log and drop.
      dequeue();
      const body = await response.text().catch(() => "");
      appendLog(parsed.sessionId, projectName, parsed.userTurns,
        `error:http_${response.status}:permanent:${body.slice(0, 100)}`);
    }
  } catch (err) {
    const isAbort = err?.name === "TimeoutError" || err?.name === "AbortError";
    // A timeout is normal: the server usually finishes after we stop waiting.
    // The queued copy is resent later and the server ignores identical text.
    const disposition = isAbort
      ? `queued:unconfirmed_after_${FETCH_TIMEOUT_MS}ms`
      : `error:fetch:${err.message}`;
    appendLog(parsed.sessionId, projectName, parsed.userTurns, disposition);
  }

  // Use any time left to resend older queued captures
  await processRetryQueue(ingestUrl, mcpKey);

  process.exit(0);
}

main().catch((err) => {
  appendLog("unknown", "unknown", 0, `error:main:${err.message}`);
  process.exit(0);
});
