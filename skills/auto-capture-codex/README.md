# Auto-Capture Codex Adapter

> Codex CLI adapter for the [auto-capture](../auto-capture/) skill, adding automatic session-end capture of Codex sessions to Open Brain via a Codex `SessionEnd` hook.

## Relationship to Upstream Skill

This adapter automates the timing of the upstream
[auto-capture skill](../auto-capture/): it captures when a Codex session ends. What
it sends is different. The base skill captures a short summary and leaves out raw
transcripts. A hook has no model to write a summary, so this adapter sends the
conversation text itself (see [What Leaves Your Machine](#what-leaves-your-machine)).
It is the Codex sibling of the
[auto-capture-claude-code](../auto-capture-claude-code/) adapter.

## What It Does

The adapter installs as a Codex `SessionEnd` hook. When a session ends:

1. The hook finds the session's rollout transcript by its path or session ID, and
   checks that it belongs to that session.
2. It skips sessions with fewer than 3 user turns, sessions already captured, and
   sessions that appear to contain credentials (see [Screening](#screening)).
3. It adds the session to a local queue, starts a detached background worker and
   exits. Codex allows `SessionEnd` hooks at most 3 seconds, and an ingest can
   take 10-30.
4. The worker screens the transcript again, formats it, caps it to a safe size and
   POSTs it to the Open Brain REST `/ingest` endpoint for automatic thought
   extraction. It then retries up to 3 older queued sessions.

If the worker is killed or the request fails, the session stays queued. Each later
session end retries queued sessions that are at least 2 minutes old. After 5 failed
attempts, an entry moves to `data/capture-retry-queue/dead/`.

A session is not sent again after a capture is recorded, so turns added when you
resume it later are not sent. If a request succeeds but its reply is lost, the retry
can create a duplicate.

## What Leaves Your Machine

Your messages and the assistant's final messages go to your Open Brain, up to 24,000
characters per session unless you raise `OB_CAPTURE_MAX_CHARS`. The `open-brain-rest`
gateway in this repository stores that text as one thought and sends it to OpenRouter
for an embedding and metadata. Tool calls, tool output and the context Codex generates (such as
`AGENTS.md`) are not sent.

## Screening

The hook refuses the whole session, and logs only the reason, if it finds:

- A private key (PEM or PGP) or an `otpauth://` link (a one-time-password setup code)
- A JSON Web Token, or a token with a known prefix (OpenAI, Anthropic, GitHub,
  GitLab, Slack, Stripe, Google, AWS, Supabase and Tailscale)
- An `Authorization` value, an `x-...-key` header, a URL with a key or
  password in it, or a value assigned to a name such as `password` or `API_KEY`
- Bitwarden output that mentions a password, secret, vault, secure note or token
- Computer-use tool calls, or user messages with images or other non-text content

It checks messages, tool calls and tool output, not only the text that would be
sent. Expect false positives, such as sessions that work on test keys.

This is pattern matching, not a guarantee: a secret that matches no pattern is
sent. For example, a password or an `x-...-key` value under 16 characters is not
caught. Neither is a password in a URL if it is under 6 characters, contains a `/`,
a space, a quotation mark or a backtick, or looks like a placeholder or local
default, such as `postgres`, or if it or the user name is over about 1,000
characters. Don't install the hook if your sessions must never leave your machine.

## Why This Isn't the Claude Code Adapter

Codex stores transcripts as "rollout" JSONL: `response_item` records whose payload
is a `message` with a `user` or `assistant` role and, in older versions, `event_msg`
records with `payload.type == "user_message"` / `"agent_message"`. The Claude Code
adapter parses **zero** turns from a Codex rollout and silently captures nothing, so
Codex needs its own parser. This script provides it.

## Prerequisites

- Codex CLI 0.145.0 or later (the first version with `SessionEnd` hooks)
- Node.js 18+ (native `fetch`)
- A deployed Open Brain with the `open-brain-rest` Edge Function (`/ingest`) and an `MCP_ACCESS_KEY`

## Install

### 1. Copy the script

```bash
mkdir -p ~/.codex/open-brain
cp skills/auto-capture-codex/capture-codex-session.mjs ~/.codex/open-brain/
```

### 2. Provide credentials

Create `~/.codex/open-brain/.env.local` (readable only by you):

```bash
SUPABASE_URL=https://<your-ref>.supabase.co
MCP_ACCESS_KEY=<your access key>
```

```bash
chmod 600 ~/.codex/open-brain/.env.local
```

The script reads `.env.local` from its own directory by default. If you place
the script elsewhere, point it at the config directory with `OB_CAPTURE_ROOT`.
Never put the access key directly in `config.toml`.

### 3. Register the SessionEnd hook

Add to `~/.codex/config.toml`:

```toml
[[hooks.SessionEnd]]

[[hooks.SessionEnd.hooks]]
type = "command"
command = "node /ABSOLUTE/PATH/TO/.codex/open-brain/capture-codex-session.mjs"
timeout = 3
```

Set `timeout = 3`, the most Codex allows for this event. The default is 1 second.

Codex loads hooks at session start, so start a fresh Codex session after editing
the config. Codex skips a new hook until you review and trust it.

## Verify

End a real Codex session with at least 3 user turns, wait a minute, then run:

```bash
tail -5 ~/.codex/open-brain/logs/ambient-capture.log
```

Expected outcome: the log shows `scheduled:session_end`, `worker:started`, `sending`
and `captured:...`.

| Disposition | Meaning |
| ----------- | ------- |
| `scheduled:session_end` | The session passed screening and is queued |
| `captured:...` | Success: Open Brain accepted the session |
| `skipped:too_short` | Under the minimum user-turn threshold |
| `skipped:already_captured` | This session was already captured |
| `skipped:no_transcript` | No transcript matches this session |
| `skipped:transcript_gone` | The transcript was deleted while the session was queued |
| `skipped:private_key`, `skipped:token_pattern` and similar | [Screening](#screening) refused the session |
| `error:missing_env` | `SUPABASE_URL` / `MCP_ACCESS_KEY` not found. The session stays queued |
| `error:fetch:...:attempt_N` | The request failed. The session is retried |

If `worker:exit_...` or `worker:started` is still missing after 5 minutes, the worker
was probably killed. Look in `data/capture-retry-queue/` for sessions that are still
waiting.

## Configuration

| Env var | Default | Purpose |
| ------- | ------- | ------- |
| `OB_CAPTURE_ROOT` | script directory | Where `.env.local`, `logs/`, `state/`, and the retry queue live |
| `OB_CAPTURE_MIN_USER_TURNS` | `3` | Minimum user turns before capturing |
| `OB_CAPTURE_MAX_CHARS` | `24000` | Payload size cap (embedding token limit). Values under 1000 are ignored |
| `FETCH_TIMEOUT_MS` | `90000` | Ingest request timeout. Can only be shortened |

## Notes

- The payload is capped at 24k chars because the ingest embedding model has a
  ~8191-token limit; oversized payloads otherwise fail with HTTP 500. The cap
  keeps the start and end of the session and drops the middle with a marker.
- Each capture spends a small amount of LLM credit on metadata extraction.
