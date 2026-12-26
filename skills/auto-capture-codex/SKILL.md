---
name: auto-capture-codex
description: |
  Codex CLI adapter for the auto-capture skill. Automatically captures Codex
  sessions to Open Brain at session end via a SessionEnd hook — no manual "wrap up"
  needed. Use this when you want every meaningful Codex session preserved to
  Open Brain automatically. Parses Codex's rollout transcript format.
author: Ezana Azene
version: 1.0.0
---

# Auto-Capture Codex Adapter

Codex adapter for the upstream [auto-capture skill](../auto-capture/). The base
skill is a behavioral protocol that captures a short summary at a session close.
This adapter is a hook script that runs automatically when a Codex session ends,
without a verbal trigger, and sends the conversation text itself.

## Why an adapter (and why not the Claude Code one)

Each agent stores its transcript differently, so each needs its own parser:

- **Claude Code** writes JSONL with `type:user` / `type:assistant` records.
- **Codex** writes "rollout" JSONL under `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`,
  where conversation turns live in `response_item` messages and, in older versions,
  in `event_msg` records with `payload.type == "user_message"` / `"agent_message"`.

Pointing the Claude Code adapter at Codex parses **zero** turns and silently
captures nothing. This adapter parses the Codex rollout format directly.

## How it works

1. The hook runs on **`SessionEnd`**, once per session. Codex allows it at most 3
   seconds, so it only queues the session and starts a detached worker, which does
   the sending.
2. It resolves the rollout transcript by the path on stdin, then by the
   `session_id` in the filename, and accepts it only if its metadata matches the
   session. It never guesses from the folder alone.
3. Context that Codex generates, such as `AGENTS.md`, is not counted or sent. Short
   sessions (< 3 user turns) and already-captured ones are skipped.
4. Sessions that appear to contain credentials, and computer-use sessions, are
   refused. The worker screens the transcript again right before sending. This is
   pattern matching, not a guarantee.
5. The formatted transcript is capped at 24k chars (embedding token limit) and
   POSTed to the Open Brain REST `/ingest` endpoint for automatic thought
   extraction.
6. A session whose worker was killed or whose request failed stays queued, and
   later session ends retry it.

All errors are logged and swallowed — the hook never blocks Codex shutdown.

## Files

- `capture-codex-session.mjs` — the hook script (Node 18+, no dependencies).

## Setup

See [README.md](./README.md) for full install steps. In short:

1. Copy `capture-codex-session.mjs` to a stable location (e.g. `~/.codex/open-brain/`).
2. Put `SUPABASE_URL` and `MCP_ACCESS_KEY` in a `.env.local` beside it (or set
   them in the environment). Override the config/log/state root with
   `OB_CAPTURE_ROOT` if the script lives elsewhere.
3. Register a `SessionEnd` hook with `timeout = 3` in `~/.codex/config.toml`
   pointing at the script. This needs Codex CLI 0.145.0 or later.

## Verify

After a real Codex session ends, wait a minute and check the log:

```
tail -5 <capture-root>/logs/ambient-capture.log
```

A working capture ends with `disposition=captured:...`. A `skipped:` line gives
the reason a session was not sent. After an `error:fetch` line, the session stays
queued and is retried, up to 5 attempts.

## Environment knobs

- `OB_CAPTURE_ROOT` — where `.env.local`, `logs/`, `state/`, and the retry queue live (default: the script's directory).
- `OB_CAPTURE_MIN_USER_TURNS` — minimum user turns to capture (default 3).
- `OB_CAPTURE_MAX_CHARS` — payload size cap (default 24000).
- `FETCH_TIMEOUT_MS` — ingest request timeout (default 90000, can only be shortened).
