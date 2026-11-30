# Running Open Brain on Local PostgreSQL (no Supabase)

> Goal: run the Open Brain memory system on a **local PostgreSQL + pgvector** database and a
> **locally-hosted MCP server**, then connect it as a shared memory backend to any number of
> other projects / AI clients (Claude Code, Cursor, Codex, etc.).
>
> This document explains **what depends on Supabase**, **why**, and **exactly how to replace each
> piece with local Postgres**, plus a phased execution plan and ready-to-use artifacts.

> **⚠️ What actually shipped (see [README.md](README.md)):** the plan below was written for an
> OpenRouter-only, `vector(1536)` first cut. The delivered build evolved past it:
> **`halfvec(3072)`** embeddings (pgvector HNSW caps `vector` at 2000 dims), a **Node LLM factory**
> (port of `shared/llm_factory`) with **Vertex Gemini + OpenRouter provider chains** (failover/race),
> and an env-driven **`EMBEDDING_DIM`** single source of truth. The DB backend is **Homebrew
> `postgresql@17`** (Docker was removed). The Supabase→Postgres analysis in this doc is still
> accurate; the Docker/LLM/embedding sections are superseded by the README.

---

## 1. TL;DR — what changes and what doesn't

Open Brain has three layers. Only the bottom two are coupled to Supabase.

| Layer | Supabase version | Local version | Effort |
| --- | --- | --- | --- |
| **Embeddings + metadata** (OpenRouter) | OpenRouter HTTP API | **Unchanged** (or swap to local Ollama, optional) | none |
| **MCP server** (`server/index.ts`) | Supabase Edge Function (Deno) | Local **Node** process (Hono + `@hono/node-server`) | rewrite data layer only |
| **Database** | Supabase cloud Postgres + PostgREST + RLS | Local **Postgres + pgvector** in Docker | drop RLS, run SQL |

**The single biggest change:** the server talks to the DB through `@supabase/supabase-js`, which is
a client for **PostgREST** (Supabase's auto-generated REST API) — not for Postgres directly. Local
Postgres has no PostgREST, so we replace ~7 `supabase.rpc()` / `supabase.from()` calls with direct
SQL using the `pg` driver. The SQL schema itself (tables, `match_thoughts`, `upsert_thought`) is
**plain, portable Postgres/pgvector** and moves over almost unchanged.

Everything else — the MCP protocol, the 6 tools, the `x-brain-key` auth, embeddings — is untouched.

---

## 2. Architecture side-by-side

```
SUPABASE (as shipped)                          LOCAL POSTGRES (target)
─────────────────────                          ───────────────────────
AI client (Claude/Cursor/…)                    AI client (Claude/Cursor/…)
      │ MCP over HTTPS                                │ MCP over HTTP (localhost)
      ▼                                               ▼
Supabase Edge Function (Deno)                  Node process (Hono) on localhost:8787
  server/index.ts                                local-postgres/server.mjs
  ├─ OpenRouter  ── embeddings/metadata          ├─ OpenRouter  ── embeddings/metadata
  └─ supabase-js ── PostgREST REST API           └─ pg driver   ── direct SQL (TCP 5432)
                          │                                            │
                          ▼                                            ▼
        Supabase Postgres + pgvector                    Docker Postgres + pgvector
        + PostgREST + RLS/service_role                  (plain superuser, no RLS)
```

---

## 3. Every Supabase dependency, and how to overcome it

### 3.1 Hosting: Edge Function (Deno) → local Node process

**What it uses:** `server/index.ts` starts with `import "jsr:@supabase/functions-js/edge-runtime.d.ts"`
and ends with `Deno.serve(app.fetch)`, reading config from `Deno.env.get(...)`. It's built to be
deployed with `supabase functions deploy`.

**Why it's a dependency:** JSR imports, `Deno.env`, `Deno.serve`, and the auto-injected
`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` env vars only exist inside the Supabase/Deno runtime.

**How to overcome:** Host the exact same Hono app under Node. The repo already proves this works —
`server/test-stateless.mjs` runs the identical per-request MCP pattern using `@hono/node-server`.
So we:
- Replace `Deno.serve(app.fetch)` with `serve({ fetch: app.fetch, port })` from `@hono/node-server`.
- Replace `Deno.env.get("X")` with `process.env.X` (via `dotenv`).
- Drop the `jsr:` type import (Node doesn't need it).

> **Note on the repo guardrail:** `CLAUDE.md` says *"MCP servers must be remote (Supabase Edge
> Functions), not local."* That rule governs **contributions to the public OB1 repo** — it keeps
> community submissions uniform. It is **not** a technical constraint. For your own memory backend
> used across your own projects, a local MCP server is fully supported by every MCP client. Just
> don't submit the local variant back upstream as a contribution.

### 3.2 Data access: `@supabase/supabase-js` (PostgREST) → `pg` (direct SQL)

This is the real work. `@supabase/supabase-js` is **not** a Postgres driver — it issues HTTP calls
to PostgREST, which Supabase auto-generates on top of the DB. Local Postgres has no PostgREST, so we
translate each call to SQL run through the `pg` driver. There are exactly **7 call sites**:

| # | Tool | supabase-js call | Direct SQL replacement |
| --- | --- | --- | --- |
| 1 | `search` | `rpc("match_thoughts", {…})` | `SELECT * FROM match_thoughts($1::vector,$2,$3,$4::jsonb)` |
| 2 | `fetch` | `from("thoughts").select(…).eq("id",id).single()` | `SELECT … FROM thoughts WHERE id=$1` |
| 3 | `search_thoughts` | `rpc("match_thoughts", {…})` | same as #1 |
| 4 | `list_thoughts` | `from("thoughts").select().order().limit().contains().gte()` | one dynamic `SELECT … WHERE … ORDER BY created_at DESC LIMIT` |
| 5 | `thought_stats` | `from("thoughts").select("*",{count:"exact",head:true})` + full select | `SELECT count(*)…` + `SELECT metadata,created_at…` |
| 6 | `capture_thought` | `rpc("upsert_thought", {…})` | `SELECT upsert_thought($1,$2::jsonb) AS result` |
| 7 | `capture_thought` | `from("thoughts").update({embedding}).eq("id",id)` | `UPDATE thoughts SET embedding=$1::vector WHERE id=$2` |

Key mapping rules:
- **`.rpc(fn, args)`** → `SELECT * FROM fn(...)` (for `RETURNS TABLE`) or `SELECT fn(...) AS result`.
- **`.from(t).select()`** → `SELECT`. `.eq` → `WHERE col = $n`. `.order` → `ORDER BY`. `.limit` → `LIMIT`.
- **`.contains("metadata", {type})`** → `metadata @> $n::jsonb` (jsonb containment — identical semantics).
- **`.gte("created_at", iso)`** → `created_at >= $n`.
- **`.select("*", {count:"exact", head:true})`** → `SELECT count(*) FROM thoughts`.
- **Vectors:** `pg` can't send a JS array as `vector`. Format the embedding as a pgvector literal
  string `'[0.1,0.2,…]'` and cast with `::vector`. (A one-line helper does this — see §6.3.)

The full rewritten server is in §6.3, ready to drop in.

### 3.3 Auth model: RLS + `service_role` → plain owner connection

**What it uses:** Getting-started Step 2.4/2.5 runs:
```sql
alter table thoughts enable row level security;
create policy "Service role full access" on thoughts for all using (auth.role() = 'service_role');
grant select, insert, update, delete on table public.thoughts to service_role;
```

**Why it's a dependency:** `auth.role()` is a Supabase function (from its GoTrue/`auth` schema).
The `service_role` login role is a Supabase construct. Neither exists in vanilla Postgres, and the
service is what supabase-js authenticates as.

**How to overcome:** For a **single-user local** brain you don't need row-level isolation at all.
Connect as the database **owner** (e.g. `postgres`) and simply **omit** the RLS block and the
`service_role` grant. The owner has full CRUD by default. (If you later want multi-user isolation on
local Postgres, use native Postgres roles + RLS keyed off `current_user` or a session GUC instead of
`auth.role()` — see `primitives/rls/` for the concept, but rewrite the policy predicate.)

### 3.4 Auto-injected env vars → your own `DATABASE_URL`

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically inside Edge Functions.
Locally we replace both with a single `DATABASE_URL` (standard Postgres connection string) and let
`pg` connect over TCP. `OPENROUTER_API_KEY` and `MCP_ACCESS_KEY` carry over unchanged.

### 3.5 pgvector extension

Supabase toggles pgvector in the dashboard. Locally, use the **`pgvector/pgvector`** Docker image
(pgvector pre-compiled) and run `CREATE EXTENSION IF NOT EXISTS vector;`. Everything else in the
schema — `gen_random_uuid()`, `hnsw` index, `<=>` cosine operator, `jsonb`, triggers — is core
Postgres 14+ and works identically.

### 3.6 OpenRouter (not a Supabase dependency — but noting it)

Embeddings (`text-embedding-3-small`, 1536-dim) and metadata extraction (`gpt-4o-mini`) go to
OpenRouter over HTTPS. This has **nothing to do with Supabase** and works unchanged from a local
process. **Optional:** to make the whole stack offline/free, swap embeddings to a local Ollama model
(e.g. `nomic-embed-text`) — see §8. If you do, you must change the vector dimension to match the new
model and re-create the column/index.

---

## 4. Differences cheat-sheet (quick reference)

| Concern | Supabase | Local Postgres | Action |
| --- | --- | --- | --- |
| DB host | cloud | Docker `pgvector/pgvector:pg17` | `docker compose up` |
| DB driver | PostgREST via supabase-js | `pg` (node-postgres) | rewrite 7 calls |
| Connection | project URL + service key | `DATABASE_URL` | env var |
| pgvector | dashboard toggle | `CREATE EXTENSION vector` | in schema.sql |
| Schema/functions | SQL editor | `psql -f schema.sql` | portable, near-identical |
| RLS / service_role | required | drop it | omit blocks |
| Runtime | Deno Edge Function | Node + `@hono/node-server` | swap 3 lines |
| Env | auto-injected | `.env` + `dotenv` | manual |
| Deploy | `supabase functions deploy` | `node server.mjs` (or pm2/systemd) | run locally |
| Reachability | public HTTPS URL | `http://localhost:8787/` | localhost / LAN |
| Embeddings | OpenRouter | OpenRouter (or Ollama) | unchanged |
| Client config | `?key=` in remote URL | `--transport http` + header/URL | per client |

---

## 5. Execution plan (phased)

Each phase is independently testable. Don't start a phase until the previous one is green.

**Phase 0 — Prereqs (5 min)** — *all present on this machine ✅*
- `postgresql@17` + `pgvector` installed via brew ✅ (no Docker needed).
- Node ≥ 18 (`node --version` → v26 ✅).
- An OpenRouter API key with a few dollars of credit (or plan to use Ollama, §8).
- Generate an access key: `openssl rand -hex 32`.

**Phase 1 — Database up (10 min)** — native brew Postgres
- `brew services start postgresql@17` (service is currently stopped).
- `createdb openbrain`.
- Apply `schema.sql` (§6.2) — the Open Brain tables/functions **minus RLS**. `CREATE EXTENSION
  vector` works because the brew `pgvector` formula is already installed.
- Verify: `\d thoughts` shows the columns; `\df match_thoughts` and `\df upsert_thought` exist.

**Phase 2 — Local MCP server (20 min)**
- Create `local-postgres/` Node project: `server.mjs`, `package.json`, `.env` (§6.3–6.5).
- `npm install`, then `node server.mjs` → listens on `http://localhost:8787/`.
- Smoke test with `curl` (MCP `initialize` + `tools/list`) — see §7.

**Phase 3 — End-to-end capture/search (10 min)**
- `capture_thought` a test note → confirm a row appears in Postgres with a non-null embedding.
- `search_thoughts` for it → confirm semantic retrieval works.

**Phase 4 — Wire into your other projects (5 min each)**
- Add the server to each AI client (§7.3). One server, many clients, one shared brain.

**Phase 5 — Make it durable (optional)**
- Run the server under `pm2`/`launchd`/`systemd` so it survives reboots.
- Back up the Docker volume (`pg_dump`) on a schedule.

---

## 6. Ready-to-use artifacts

These are the concrete files to create under `local-postgres/`. (Ask me and I'll write them all to
disk — this doc keeps them inline so you can review first.)

### 6.1 Database — native brew Postgres (primary path on this machine)

You already have `postgresql@17` + `pgvector` via Homebrew, so **no Docker or compose file is
needed**. Just start the service and create the database:

```bash
# Put postgresql@17's bin on PATH for this shell (brew keeps it keg-only-ish):
export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"

brew services start postgresql@17   # start the local server (survives reboots)
createdb openbrain                  # your OS user is the DB superuser on brew PG
```

The connection string is `postgres://<your-os-user>@localhost:5432/openbrain` — brew Postgres uses
your macOS username (e.g. `alice`) as the superuser with local `trust` auth, so **no password**.

<details><summary>Alternative: Docker (if you'd rather not use the brew service)</summary>

```yaml
# docker-compose.yml
services:
  db:
    image: pgvector/pgvector:pg17
    container_name: open-brain-db
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: openbrain
      POSTGRES_DB: openbrain
    ports: ["5432:5432"]
    volumes: [ open_brain_pgdata:/var/lib/postgresql/data ]
volumes:
  open_brain_pgdata:
```
DATABASE_URL for this path: `postgres://postgres:openbrain@localhost:5432/openbrain`.
</details>

### 6.2 `schema.sql` (Open Brain schema, RLS removed)

Identical to `docs/01-getting-started.md` Steps 2.2/2.3/2.6, with the vector extension added and the
RLS/service_role blocks (Steps 2.4/2.5) **omitted** — they don't apply locally.

```sql
CREATE EXTENSION IF NOT EXISTS vector;

-- Thoughts table (guardrail: never alter/drop existing columns; adding is fine)
CREATE TABLE IF NOT EXISTS thoughts (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  content text NOT NULL,
  embedding vector(1536),
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS thoughts_embedding_idx ON thoughts USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS thoughts_metadata_idx  ON thoughts USING gin (metadata);
CREATE INDEX IF NOT EXISTS thoughts_created_idx   ON thoughts (created_at DESC);

CREATE OR REPLACE FUNCTION update_updated_at() RETURNS trigger AS $$
BEGIN new.updated_at = now(); RETURN new; END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS thoughts_updated_at ON thoughts;
CREATE TRIGGER thoughts_updated_at BEFORE UPDATE ON thoughts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Semantic search
CREATE OR REPLACE FUNCTION match_thoughts(
  query_embedding vector(1536),
  match_threshold float DEFAULT 0.7,
  match_count int DEFAULT 10,
  filter jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE (id uuid, content text, metadata jsonb, similarity float, created_at timestamptz)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT t.id, t.content, t.metadata,
         1 - (t.embedding <=> query_embedding) AS similarity,
         t.created_at
  FROM thoughts t
  WHERE 1 - (t.embedding <=> query_embedding) > match_threshold
    AND (filter = '{}'::jsonb OR t.metadata @> filter)
  ORDER BY t.embedding <=> query_embedding
  LIMIT match_count;
END; $$;

-- Dedup fingerprint + upsert
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS content_fingerprint text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_thoughts_fingerprint
  ON thoughts (content_fingerprint) WHERE content_fingerprint IS NOT NULL;

CREATE OR REPLACE FUNCTION upsert_thought(p_content text, p_payload jsonb DEFAULT '{}')
RETURNS jsonb AS $$
DECLARE v_fingerprint text; v_id uuid;
BEGIN
  v_fingerprint := encode(sha256(convert_to(
    lower(trim(regexp_replace(p_content, '\s+', ' ', 'g'))), 'UTF8')), 'hex');
  INSERT INTO thoughts (content, content_fingerprint, metadata)
  VALUES (p_content, v_fingerprint, COALESCE(p_payload->'metadata', '{}'::jsonb))
  ON CONFLICT (content_fingerprint) WHERE content_fingerprint IS NOT NULL DO UPDATE
    SET updated_at = now(),
        metadata = thoughts.metadata || COALESCE(EXCLUDED.metadata, '{}'::jsonb)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint);
END; $$ LANGUAGE plpgsql;
```

> Note: `pgcrypto` provides `gen_random_uuid()` on older Postgres; on PG 14+ it's built in. If you
> hit "function gen_random_uuid() does not exist", add `CREATE EXTENSION IF NOT EXISTS pgcrypto;`.

### 6.3 `server.mjs` (the rewritten MCP server — data layer on `pg`)

This preserves the 6 tools, the auth, and the stateless per-request pattern **verbatim** from
`server/index.ts`. Only the DB layer changed: a small `db` module replaces every supabase-js call.

```js
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { z } from "zod";
import pg from "pg";

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MCP_ACCESS_KEY = process.env.MCP_ACCESS_KEY;
const PORT = Number(process.env.PORT || 8787);
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const CITATION_BASE_URL = process.env.OPEN_BRAIN_CITATION_BASE_URL || "https://openbrain.local/thoughts";

// pgvector literal: number[] -> '[0.1,0.2,...]'
const toVector = (arr) => `[${arr.join(",")}]`;

const thoughtTitle = (content, createdAt) => {
  const first = content.replace(/\s+/g, " ").trim().slice(0, 80);
  const prefix = createdAt ? new Date(createdAt).toLocaleDateString() : "Open Brain";
  return first ? `${prefix} - ${first}` : `${prefix} thought`;
};
const thoughtUrl = (id) => `${CITATION_BASE_URL.replace(/\/$/, "")}/${id}`;

// ── DB layer (replaces @supabase/supabase-js) ────────────────────────────────
const db = {
  async matchThoughts(embedding, threshold, count) {
    const { rows } = await pool.query(
      `SELECT * FROM match_thoughts($1::vector, $2, $3, $4::jsonb)`,
      [toVector(embedding), threshold, count, "{}"]
    );
    return rows;
  },
  async getThought(id) {
    const { rows } = await pool.query(
      `SELECT id, content, metadata, created_at, updated_at FROM thoughts WHERE id = $1`, [id]
    );
    return rows[0] || null;
  },
  async listThoughts({ limit, type, topic, person, days }) {
    const { rows } = await pool.query(
      `SELECT content, metadata, created_at FROM thoughts
       WHERE ($2::text  IS NULL OR metadata @> jsonb_build_object('type', $2::text))
         AND ($3::text  IS NULL OR metadata @> jsonb_build_object('topics', jsonb_build_array($3::text)))
         AND ($4::text  IS NULL OR metadata @> jsonb_build_object('people', jsonb_build_array($4::text)))
         AND ($5::int   IS NULL OR created_at >= now() - ($5::int * interval '1 day'))
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit, type ?? null, topic ?? null, person ?? null, days ?? null]
    );
    return rows;
  },
  async stats() {
    const count = (await pool.query(`SELECT count(*)::int AS n FROM thoughts`)).rows[0].n;
    const rows = (await pool.query(
      `SELECT metadata, created_at FROM thoughts ORDER BY created_at DESC`)).rows;
    return { count, rows };
  },
  async upsertThought(content, payload) {
    const { rows } = await pool.query(
      `SELECT upsert_thought($1, $2::jsonb) AS result`, [content, JSON.stringify(payload)]);
    return rows[0].result; // { id, fingerprint }
  },
  async setEmbedding(id, embedding) {
    await pool.query(`UPDATE thoughts SET embedding = $1::vector WHERE id = $2`,
      [toVector(embedding), id]);
  },
};

// ── OpenRouter (unchanged) ───────────────────────────────────────────────────
async function getEmbedding(text) {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "openai/text-embedding-3-small", input: text }),
  });
  if (!r.ok) throw new Error(`OpenRouter embeddings failed: ${r.status} ${await r.text().catch(()=> "")}`);
  return (await r.json()).data[0].embedding;
}
async function extractMetadata(text) {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content:
`Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.` },
        { role: "user", content: text },
      ],
    }),
  });
  try { return JSON.parse((await r.json()).choices[0].message.content); }
  catch { return { topics: ["uncategorized"], type: "observation" }; }
}

// ── MCP server (tool bodies identical in behavior to server/index.ts) ─────────
function buildServer() {
  const server = new McpServer({ name: "open-brain", version: "1.0.0" });
  const ok  = (text) => ({ content: [{ type: "text", text }] });
  const err = (text) => ({ content: [{ type: "text", text }], isError: true });

  server.registerTool("search",
    { title: "Search Open Brain", description: "Search Open Brain memories by meaning (ChatGPT-compatible read-only).",
      annotations: { readOnlyHint: true }, inputSchema: { query: z.string() } },
    async ({ query }) => {
      try {
        const rows = await db.matchThoughts(await getEmbedding(query), 0.5, 10);
        const results = rows.map((t) => ({ id: t.id, title: thoughtTitle(t.content, t.created_at), url: thoughtUrl(t.id) }));
        return ok(JSON.stringify({ results }));
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  server.registerTool("fetch",
    { title: "Fetch Open Brain Thought", description: "Fetch one thought by ID (ChatGPT-compatible read-only).",
      annotations: { readOnlyHint: true }, inputSchema: { id: z.string() } },
    async ({ id }) => {
      try {
        const t = await db.getThought(id);
        if (!t) return err(`Fetch error: not found`);
        return ok(JSON.stringify({ id: t.id, title: thoughtTitle(t.content, t.created_at), text: t.content,
          url: thoughtUrl(t.id), metadata: { ...t.metadata, created_at: t.created_at, updated_at: t.updated_at } }));
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  server.registerTool("search_thoughts",
    { title: "Search Thoughts", description: "Search captured thoughts by meaning.",
      annotations: { readOnlyHint: true },
      inputSchema: { query: z.string(), limit: z.number().optional().default(10), threshold: z.number().optional().default(0.5) } },
    async ({ query, limit, threshold }) => {
      try {
        const rows = await db.matchThoughts(await getEmbedding(query), threshold, limit);
        if (!rows.length) return ok(`No thoughts found matching "${query}".`);
        const out = rows.map((t, i) => {
          const m = t.metadata || {};
          const parts = [`--- Result ${i + 1} (${(t.similarity * 100).toFixed(1)}% match) ---`,
            `Captured: ${new Date(t.created_at).toLocaleDateString()}`, `Type: ${m.type || "unknown"}`];
          if (Array.isArray(m.topics) && m.topics.length) parts.push(`Topics: ${m.topics.join(", ")}`);
          if (Array.isArray(m.people) && m.people.length) parts.push(`People: ${m.people.join(", ")}`);
          if (Array.isArray(m.action_items) && m.action_items.length) parts.push(`Actions: ${m.action_items.join("; ")}`);
          parts.push(`\n${t.content}`); return parts.join("\n");
        });
        return ok(`Found ${rows.length} thought(s):\n\n${out.join("\n\n")}`);
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  server.registerTool("list_thoughts",
    { title: "List Recent Thoughts", description: "List recent thoughts with optional filters.",
      annotations: { readOnlyHint: true },
      inputSchema: { limit: z.number().optional().default(10), type: z.string().optional(),
        topic: z.string().optional(), person: z.string().optional(), days: z.number().optional() } },
    async ({ limit, type, topic, person, days }) => {
      try {
        const rows = await db.listThoughts({ limit, type, topic, person, days });
        if (!rows.length) return ok("No thoughts found.");
        const out = rows.map((t, i) => {
          const m = t.metadata || {};
          const tags = Array.isArray(m.topics) ? m.topics.join(", ") : "";
          return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] (${m.type || "??"}${tags ? " - " + tags : ""})\n   ${t.content}`;
        });
        return ok(`${rows.length} recent thought(s):\n\n${out.join("\n\n")}`);
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  server.registerTool("thought_stats",
    { title: "Thought Statistics", description: "Summary of all captured thoughts.",
      annotations: { readOnlyHint: true }, inputSchema: {} },
    async () => {
      try {
        const { count, rows } = await db.stats();
        const types = {}, topics = {}, people = {};
        for (const r of rows) {
          const m = r.metadata || {};
          if (m.type) types[m.type] = (types[m.type] || 0) + 1;
          if (Array.isArray(m.topics)) for (const t of m.topics) topics[t] = (topics[t] || 0) + 1;
          if (Array.isArray(m.people)) for (const p of m.people) people[p] = (people[p] || 0) + 1;
        }
        const sort = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 10);
        const lines = [`Total thoughts: ${count}`,
          `Date range: ${rows.length ? new Date(rows[rows.length-1].created_at).toLocaleDateString() + " → " + new Date(rows[0].created_at).toLocaleDateString() : "N/A"}`,
          "", "Types:", ...sort(types).map(([k, v]) => `  ${k}: ${v}`)];
        if (Object.keys(topics).length) { lines.push("", "Top topics:"); for (const [k, v] of sort(topics)) lines.push(`  ${k}: ${v}`); }
        if (Object.keys(people).length) { lines.push("", "People mentioned:"); for (const [k, v] of sort(people)) lines.push(`  ${k}: ${v}`); }
        return ok(lines.join("\n"));
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  server.registerTool("capture_thought",
    { title: "Capture Thought", description: "Save a new thought (embeds + extracts metadata).",
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: { content: z.string() } },
    async ({ content }) => {
      try {
        const [embedding, metadata] = await Promise.all([getEmbedding(content), extractMetadata(content)]);
        const res = await db.upsertThought(content, { metadata: { ...metadata, source: "mcp" } });
        await db.setEmbedding(res.id, embedding);
        let msg = `Captured as ${metadata.type || "thought"}`;
        if (Array.isArray(metadata.topics) && metadata.topics.length) msg += ` — ${metadata.topics.join(", ")}`;
        if (Array.isArray(metadata.people) && metadata.people.length) msg += ` | People: ${metadata.people.join(", ")}`;
        if (Array.isArray(metadata.action_items) && metadata.action_items.length) msg += ` | Actions: ${metadata.action_items.join("; ")}`;
        return ok(msg);
      } catch (e) { return err(`Error: ${e.message}`); }
    });

  return server;
}

// ── Hono app: auth + CORS + stateless per-request MCP (same as server/index.ts) ─
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id, mcp-protocol-version, last-event-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};
const app = new Hono();
app.options("*", (c) => c.text("ok", 200, corsHeaders));
app.all("*", async (c) => {
  const provided = c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || provided !== MCP_ACCESS_KEY) {
    return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null }, 200, corsHeaders);
  }
  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, { method: c.req.raw.method, headers, body: c.req.raw.body, duplex: "half" });
    Object.defineProperty(c.req, "raw", { value: patched, writable: true });
  }
  const server = buildServer();
  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  const response = await transport.handleRequest(c);
  if (!response) return c.json({ error: "No response from MCP transport" }, 500, corsHeaders);
  response.headers.delete("mcp-session-id");
  for (const [k, v] of Object.entries(corsHeaders)) response.headers.set(k, v);
  return response;
});

serve({ fetch: app.fetch, port: PORT });
console.log(`Open Brain (local Postgres) MCP server on http://localhost:${PORT}/`);
```

### 6.4 `package.json`

```json
{
  "name": "open-brain-local",
  "private": true,
  "type": "module",
  "scripts": { "start": "node server.mjs" },
  "dependencies": {
    "@hono/mcp": "^0.1.5",
    "@hono/node-server": "^1.19.11",
    "@modelcontextprotocol/sdk": "^1.28.0",
    "dotenv": "^16.4.5",
    "hono": "^4.12.9",
    "pg": "^8.13.1",
    "zod": "^4.1.13"
  }
}
```

### 6.5 `.env` (never commit — add to `.gitignore`)

```bash
# brew Postgres (this machine): OS user as superuser, no password
DATABASE_URL=postgres://<your-macos-user>@localhost:5432/openbrain
# Docker path instead: postgres://postgres:openbrain@localhost:5432/openbrain
OPENROUTER_API_KEY=sk-or-...your-key...
MCP_ACCESS_KEY=paste-openssl-rand-hex-32-output
PORT=8787
# OPEN_BRAIN_CITATION_BASE_URL=http://localhost:3000/thoughts   # optional
```

---

## 7. Running & connecting

### 7.1 Bring it up (brew Postgres)
```bash
export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
brew services start postgresql@17
createdb openbrain
cd local-postgres
psql -d openbrain -f schema.sql
npm install
npm start            # → http://localhost:8787/
```

### 7.2 Smoke test (no client needed)
```bash
KEY=$(grep MCP_ACCESS_KEY .env | cut -d= -f2)
curl -s http://localhost:8787/ \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -H "x-brain-key: $KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```
Expect a JSON/SSE body listing the 6 tools.

### 7.3 Connect from your other projects

**Claude Code** (run in each project, or once globally with `-s user`):
```bash
claude mcp add --transport http open-brain http://localhost:8787/ \
  --header "x-brain-key: YOUR_MCP_ACCESS_KEY"
```

**Cursor / VS Code / Windsurf** — `.cursor/mcp.json` (or the client's MCP config):
```json
{ "mcpServers": { "open-brain": {
  "url": "http://localhost:8787/?key=YOUR_MCP_ACCESS_KEY"
} } }
```

**Codex** — `~/.codex/config.toml`:
```toml
[mcp_servers.open-brain]
command = "npx"
args = ["-y", "mcp-remote", "http://localhost:8787/?key=YOUR_MCP_ACCESS_KEY"]
startup_timeout_sec = 30
```

> One local server backs **all** of them simultaneously — that's the "one brain, all clients" model,
> just self-hosted. For access from other machines on your LAN, replace `localhost` with the host's
> LAN IP and bind accordingly; for internet access, front it with a tunnel (e.g. `cloudflared`) —
> but then keep the `x-brain-key` secret and consider TLS.

---

## 8. Optional: fully local embeddings (drop OpenRouter)

To remove the last cloud dependency, run embeddings through **Ollama** locally. Caveats:
- Different model → **different vector dimension**. `nomic-embed-text` is **768**, not 1536. You must
  change `vector(1536)` → `vector(768)` in `schema.sql` **and** in the `match_thoughts` signature,
  and re-embed any existing rows.
- Metadata extraction can also move to a local Ollama chat model, or be dropped (embeddings alone
  power search; metadata is a bonus layer).

Sketch (replaces `getEmbedding`):
```js
async function getEmbedding(text) {
  const r = await fetch("http://localhost:11434/api/embeddings", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "nomic-embed-text", prompt: text }),
  });
  return (await r.json()).embedding;   // 768-dim
}
```
Recommendation: **keep OpenRouter for the first working version** (zero schema churn), then switch to
Ollama as a deliberate second step if you want offline/free operation.

---

## 9. Gotchas checklist

- **Wrong vector dim** → `expected 1536 dimensions` errors. Match model output to the column.
- **`pg` + vector** → always pass the `'[...]'` string and cast `::vector`; a raw JS array won't bind.
- **`gen_random_uuid()` missing** → `CREATE EXTENSION IF NOT EXISTS pgcrypto;`.
- **Empty search results** → lower the threshold (`search_thoughts` with `threshold: 0.3`) and confirm
  the row actually has a non-null `embedding` (the capture path sets it in a second `UPDATE`).
- **401 from clients** → `x-brain-key` header (or `?key=`) must equal `MCP_ACCESS_KEY` exactly.
- **Client tears down on connect** → ensure the server returns the JSON-RPC error envelope (HTTP 200)
  on auth failure, as in §6.3 — bare 401s make strict hosts (Codex, Claude Code) drop the connection.
- **Data safety** → the Docker named volume `open_brain_pgdata` persists across restarts; back it up
  with `docker exec open-brain-db pg_dump -U postgres openbrain > backup.sql`.

---

## 10. What to do next

1. Approve this approach (Node + `pg` + Docker pgvector, keep OpenRouter).
2. I'll materialize §6.1–6.5 as real files under `local-postgres/`, `npm install`, bring up Docker,
   apply the schema, start the server, and run the §7.2 smoke test + a real capture/search to prove
   it end-to-end.
3. Then wire it into whichever projects you want as the shared memory backend.
```
