# Auto-Capture Grok Adapter

> Grok CLI adapter for the [auto-capture](../auto-capture/) skill, adding automatic session-end capture of Grok sessions to Open Brain via a native Grok `SessionEnd` hook.

## Relationship to Upstream Skill

This adapter implements the session-end capture behavior defined by the upstream
[auto-capture skill](../auto-capture/). The base skill is a behavioral protocol —
it describes when and what to capture at a session close. This adapter is the
concrete Grok binding: a hook script that fires the same capture behavior
automatically when a Grok session ends. It is the Grok sibling of the
[auto-capture-claude-code](../auto-capture-claude-code/) and
[auto-capture-codex](../auto-capture-codex/) adapters.

## What It Does

The adapter installs as a Grok `SessionEnd` hook. When a session ends:

1. The hook script locates and reads the session's `chat_history.jsonl`.
2. Short sessions (< 3 user turns) are skipped.
3. The transcript is formatted and capped to a safe size. Sessions that appear to
   contain credentials are refused (see [Screening](#screening)).
4. The rest are saved to a local retry queue and POSTed to the Open Brain REST
   `/ingest` endpoint for automatic thought extraction. The queued copy is removed
   once the server accepts it.

The hook itself only starts a detached background worker and exits, because
Grok waits at most 10 seconds for `SessionEnd` hooks when it exits and an ingest
can take 10-30 seconds. The worker does the steps above and ends within 5 minutes.
If the worker can't start, the hook only queues the session, and a later session
end sends it.

Grok has a **native `SessionEnd` event**, so the hook fires exactly once at session
end, with no per-turn firing and no debounce.

## Screening

The hook refuses the whole session if it finds any of these. It logs the reason,
never the matching text:

- A private key (PEM or PGP) or an `otpauth://` link (a one-time-password setup code)
- A JSON Web Token, or a token with a known prefix (OpenAI, Anthropic, GitHub,
  GitLab, Slack, Stripe, Google, AWS, Supabase and Tailscale)
- An `Authorization` value, an `x-...-key` header, a URL with a key or
  password in it, or a value assigned to a name such as `password` or `API_KEY`

A refused session is not queued. Queued sessions are screened again before each
retry, and deleted from the queue on a match.

It checks the text that would be sent, plus some of the text on each side of the
part dropped from long sessions. Tool output is not sent, so it is not checked.
Expect false positives, such as sessions that work on test keys.

This is pattern matching, not a guarantee: a secret that matches no pattern is
sent. For example, a password or an `x-...-key` value under 16 characters is not
caught. Neither is a password in a URL if it is under 6 characters, contains a `/`,
a space, a quotation mark or a backtick, or looks like a placeholder or local
default, such as `postgres`, or if it or the user name is over about 1,000
characters. Don't install the hook if your sessions must never leave your machine.

## Why This Isn't the Claude Code Adapter

Grok stores each session as a `chat_history.jsonl` under
`~/.grok/sessions/<url-encoded-cwd>/<session-id>/`, with its own message shape.
The Claude Code adapter parses **zero** turns from a Grok `chat_history` and
silently captures nothing, so Grok needs its own parser. This script provides it.

## Prerequisites

- Grok CLI
- Node.js 18+ (native `fetch`)
- A deployed Open Brain with the `open-brain-rest` Edge Function (`/ingest`) and an `MCP_ACCESS_KEY`

## Install

### 1. Copy the script

```bash
mkdir -p ~/.grok/hooks
cp skills/auto-capture-grok/session-end-capture-grok.mjs ~/.grok/hooks/
```

### 2. Provide credentials

Create `~/.grok/.env.local` (readable only by you):

```bash
SUPABASE_URL=https://<your-ref>.supabase.co
MCP_ACCESS_KEY=<your access key>
```

```bash
chmod 600 ~/.grok/.env.local
```

The script reads credentials only from `.env.local` in `~/.grok` (or `GROK_HOME`)
or from the process environment. It never reads a repository's own `.env.local`,
so a repository can't redirect your access key or transcripts. Never put the
access key directly in a config file.

### 3. Register the SessionEnd hook

Grok discovers hooks from `~/.grok/hooks/`. Create
`~/.grok/hooks/open-brain-auto-capture.json`:

```json
{
  "hooks": {
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /ABSOLUTE/PATH/TO/.grok/hooks/session-end-capture-grok.mjs",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

Grok loads hooks at session start. Run `/hooks` and reload, or start a fresh
Grok session, so the hook is active. You can confirm it with `grok inspect`.

## Verify

About a minute after a real Grok session ends:

```bash
tail -5 ~/.grok/logs/ambient-capture-grok.log
```

Find the line with your session's ID. You want `disposition=captured:...`. Other
outcomes:

| Disposition | Meaning |
| ----------- | ------- |
| `captured:...` | Success — a thought was ingested |
| `skipped:too_short` | Under the minimum user-turn threshold |
| `skipped:no_chat_history` | The session transcript could not be located |
| `skipped:private_key`, `skipped:token_pattern` and similar | [Screening](#screening) refused the session |
| `queued:unconfirmed_after_...ms` | No reply in time; a later session end resends it |
| `queued:worker_not_started` | The background worker couldn't start; a later session end sends it |
| `error:http_5xx` / `error:fetch:...` | Send failed; a later session end resends it (5 attempts, then `dead/`) |
| `error:refused_entry_not_deleted` | Screening refused a queued session, but its file couldn't be deleted. It was not sent; delete it from `~/.grok/data/capture-retry-queue/` |
| `error:missing_env` | `SUPABASE_URL` / `MCP_ACCESS_KEY` not found |

## Configuration

| Env var | Default | Purpose |
| ------- | ------- | ------- |
| `GROK_HOME` | `~/.grok` | Grok home: source of `.env.local`, transcripts, and `logs/`/`data/`. Must be an absolute path; a relative one is ignored |
| `OB_CAPTURE_MAX_CHARS` | `24000` | Payload size cap (embedding token limit) |
| `FETCH_TIMEOUT_MS` | `90000` | Ingest request timeout; can only be shortened |

## Notes

- The payload is capped at 24k chars because the ingest embedding model has a
  ~8191-token limit; oversized payloads otherwise fail with HTTP 500. The cap
  keeps the start and end of the session and drops the middle with a marker.
- Session transcripts are sent to Open Brain up to that cap, and each capture spends a
  small amount of LLM credit on metadata extraction.
