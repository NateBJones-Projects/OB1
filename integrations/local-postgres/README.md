# Open Brain — Local Postgres + Node LLM factory

Run Open Brain's MCP memory server on **local Postgres + pgvector**, with a **Node LLM factory**
that routes **Vertex Gemini** and **OpenRouter**
together via failover/race chains. No Supabase, no Python. Connect it to any MCP client (Claude Code,
Cursor, Codex…) as a shared memory backend.

Background analysis: **[DIFFERENCES-AND-PLAN.md](DIFFERENCES-AND-PLAN.md)** (Supabase → Postgres).

## Status — verified working end-to-end ✅
- Local **Homebrew `postgresql@17`** (pgvector 0.8.2) with `halfvec(3072)` embedding column + HNSW index.
- Node MCP server, 6 tools, `x-brain-key` auth, stateless per-request.
- LLM factory: **direct Vertex Gemini** (`gemini-3.5-flash` chat, `gemini-embedding-001` @ 3072
  embeddings) as default, **OpenRouter** as a working failover.
- Live capture + semantic search confirmed (73% self-match on Gemini embeddings).

## Architecture

```
AI client ─MCP/http─▶ server.mjs ──▶ Postgres (halfvec(3072), match_thoughts, upsert_thought)
                          │
                          ▼  llm-factory/  (provider CHAINS, failover|race, dim-guarded)
        chat:  vertex_ai/gemini-3.5-flash → vertex_proxy/… → openrouter/openai/gpt-4o-mini
        embed: vertex_ai/gemini-embedding-001 → vertex_proxy/… → openrouter/text-embedding-3-large
```

## LLM factory

Provider string `<scheme>/<model>`, one unified surface (`chat`/`embed`), env-driven.
Schemes: `vertex_ai` (direct, gcloud ADC), `vertex_proxy` (Raw Connector proxy), `openrouter`.

**Run providers in parallel, not one-or-the-other**:
- `LLM_CHAT_PROVIDERS`, `LLM_EMBEDDING_PROVIDERS` — comma-separated **chains**.
- `LLM_ROUTING=failover` (try in order) or `race` (hedge in parallel, first success wins).
- `EMBEDDING_DIM` is the **single source of truth**: it sizes the DB column, guards every result,
  and is requested from each provider (Gemini `outputDimensionality` / OpenRouter `dimensions`) so a
  mixed chain returns one consistent size. A wrong-size result is skipped, never stored.

Files: [llm-factory/index.mjs](llm-factory/index.mjs) (chains/routing/guard),
[providers/vertexAi.mjs](llm-factory/providers/vertexAi.mjs),
[providers/vertexProxy.mjs](llm-factory/providers/vertexProxy.mjs),
[providers/openrouter.mjs](llm-factory/providers/openrouter.mjs).

## Prerequisites
- A working Open Brain setup (this is an alternative backend for it).
- Node.js 18+.
- Postgres with pgvector ≥ 0.7 (for `halfvec`), e.g. Homebrew `postgresql@17` + `pgvector`.
- At least one LLM provider: an OpenRouter API key, and/or a GCP project with Vertex AI
  (see "GCP prerequisites" below).

## Steps (Homebrew Postgres)

1. Start Postgres and create the database:
   ```bash
   export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
   brew services start postgresql@17
   createdb openbrain
   ```
2. Configure the environment (`.env` is gitignored):
   ```bash
   cp .env.example .env
   ```
   Set `DATABASE_URL`, a strong `MCP_ACCESS_KEY` (`openssl rand -hex 32`), and your provider chains/keys.
3. Install dependencies: `npm install`
4. Apply the schema (substitutes `EMBEDDING_DIM`): `npm run setup-db`
5. Start the MCP server: `npm start` (serves `http://localhost:8787/`)
6. Verify: `npm run smoke` (protocol + DB, no LLM needed), then `node e2e.mjs` (live capture + search).
7. Connect a client (see "Connect a client" below).

## Expected outcome
- `npm run smoke` passes all protocol and DB checks.
- `node e2e.mjs` captures a thought and finds it again via semantic search.
- Your MCP client lists the 6 Open Brain tools and can capture/search thoughts against local Postgres.

Any other Postgres+pgvector (≥0.7 for halfvec) works too — just change `DATABASE_URL`.

## Changing the embedding dimension
`EMBEDDING_DIM` drives everything, but the DB column is fixed-size, so changing it means recreating
the table:
```bash
# edit EMBEDDING_DIM (+ matching LLM_EMBEDDING_PROVIDERS) in .env, then:
dropdb openbrain && createdb openbrain && npm run setup-db
```
e.g. uniform 1536: `EMBEDDING_DIM=1536`, `LLM_EMBEDDING_PROVIDERS=openrouter/openai/text-embedding-3-small,vertex_ai/gemini-embedding-001`.

## GCP prerequisites for the Vertex path
Direct Vertex (`vertex_ai/*`) needs, on the project:
- `gcloud auth application-default login` (ADC).
- `gcloud services enable aiplatform.googleapis.com --project=<PROJ>`.
- `gcloud services enable modelarmor.googleapis.com --project=<PROJ>` — required if your project
  enforces Model Armor; without it Gemini chat returns 403.

> `vertex_proxy` is optional: point `PROXY_BASE_URL` at your own Vertex proxy if you use one.
> Direct Vertex serves the same `gemini-embedding-001`, so it is first in the default chain.

## Containerized deployment (optional)
- `Dockerfile` — builds the MCP server image (applies schema on start, then serves :8787).
- `docker-compose.yml` — `db` (Postgres+pgvector) + `app` (the server) together.
- `.dockerignore` — keeps `.env`, `node_modules`, tests, docs out of the image.

To deploy:
```bash
docker compose up -d --build        # brings up db + app
```
Notes: the `app` service reads keys from `.env` and overrides `DATABASE_URL` to `@db:5432`. For
`vertex_ai/*` in a container, ADC isn't available — mount a GCP **service account** JSON and set
`GOOGLE_APPLICATION_CREDENTIALS` (commented placeholders are in `docker-compose.yml`). OpenRouter
needs no GCP and works as-is.

## Connect a client (Claude Code)
```bash
claude mcp add --transport http open-brain http://localhost:8787/ \
  --header "x-brain-key: $(grep MCP_ACCESS_KEY .env | cut -d= -f2)"
```
Cursor/Codex/others: [DIFFERENCES-AND-PLAN.md](DIFFERENCES-AND-PLAN.md) §7.3.

This server exposes 6 MCP tools. To keep your client's tool surface lean, see the
[MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md).

## Files
| File | Purpose |
| --- | --- |
| `schema.sql` | `thoughts` + `match_thoughts` + `upsert_thought` (`halfvec(__DIM__)` template) |
| `docker-compose.yml` | **Not for local use** — Postgres+pgvector for cloud/containerized deployment |
| `setup-db.mjs` | Applies schema with `EMBEDDING_DIM` substituted (Docker or brew) |
| `server.mjs` | MCP server — 6 tools, `pg` data layer, uses the LLM factory |
| `llm-factory/` | Node port: provider chains, failover/race, dimension guard |
| `smoke-test.mjs` / `e2e.mjs` | Protocol/DB checks / live capture+search |
| `.env` / `.env.example` | Config (gitignored / template) |
