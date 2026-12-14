# Open Brain on Floo Postgres

> Run the OB1 brain database on Floo managed Postgres instead of Supabase, keeping the same `thoughts` schema, pgvector search, and MCP interface.

## What It Does

This recipe provisions the Open Brain database on [Floo](https://getfloo.com): Floo lets you build and run production web apps with your agent, with hosting, Postgres, auth, scheduled jobs, and storage managed through its MCP server and API. Here only the database moves: `schema.sql` creates the same `thoughts` table, HNSW vector index, `match_thoughts()` search function, and fingerprint `upsert_thought()` from the [Getting Started guide](../../docs/01-getting-started.md) on a Floo Postgres database, and your existing Open Brain MCP setup then uses that database's connection string instead of a Supabase project's.

Two Supabase-specific pieces do not carry over, and this recipe does not pretend they do:

- No Row Level Security policy using `auth.role() = 'service_role'`, and no `service_role` grant: those are Supabase concepts. On Floo, access is controlled by the database connection credentials, so keep the connection string in secrets or environment variables and never commit it.
- No Supabase REST API or Edge Functions are created here. This recipe covers the database only; the MCP server or capture code you already run keeps its own hosting and just points at the new database.

## Prerequisites

- A working Open Brain setup ([guide](../../docs/01-getting-started.md)), or at least a client and MCP setup ready to point at a new database
- A Floo account and a Floo API key (`FLOO_KEY`). Floo's MCP server is at `https://api.getfloo.com/mcp` (Streamable HTTP, OAuth or `Authorization: Bearer` with your Floo API key); see the [Floo MCP guide](https://getfloo.com/docs/guides/mcp)
- `psql` (from a local Postgres install) to run the migration
- An OpenRouter API key, if your existing setup uses one for embeddings, unchanged by this recipe

> [!IMPORTANT]
> Step 1 creates the `vector` extension first. If Floo Postgres refuses `create extension vector` on your database, stop there and do not run the rest of `schema.sql`: without pgvector the `thoughts` table cannot store or search embeddings, and the rest of this recipe will not work.

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
OPEN BRAIN ON FLOO POSTGRES -- CREDENTIAL TRACKER
--------------------------------------

FROM FLOO
  Floo API key (FLOO_KEY):  ____________
  Database connection string (DATABASE_URL): ____________

FROM YOUR OPEN BRAIN SETUP
  OpenRouter API key:       ____________

--------------------------------------
```

## Steps

![Step 1](https://img.shields.io/badge/Step_1-Provision_the_Database_on_Floo-1E88E5?style=for-the-badge)

**1. Create the app and Postgres database:** Ask your agent, through the Floo MCP server (`https://api.getfloo.com/mcp`, authenticated with `FLOO_KEY`), to create an app with a Postgres database for Open Brain, or create it through the Floo API the same way you create your other Floo apps.

**2. Copy the connection string:** Save the database connection string Floo returns as `DATABASE_URL`. Treat it like a password: it is the only access control on this database.

✅ **Done when:** You have a `DATABASE_URL` for an empty Floo Postgres database in your credential tracker, and it is not in any git-tracked file.

![Step 2](https://img.shields.io/badge/Step_2-Run_the_Schema-1E88E5?style=for-the-badge)

**1. Run the migration from this folder:**

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql
```

`schema.sql` enables pgvector, then creates the `thoughts` table (with the `content_fingerprint` column from Step 2.6 of the Getting Started guide), its indexes, the `updated_at` trigger, `match_thoughts()`, and `upsert_thought()`.

✅ **Done when:** `psql` finishes with no errors, and `\d thoughts` in `psql "$DATABASE_URL"` shows the columns: id, content, embedding, metadata, content_fingerprint, created_at, updated_at.

![Step 3](https://img.shields.io/badge/Step_3-Point_Your_Setup_at_Floo-1E88E5?style=for-the-badge)

**1. Replace the database connection in your existing Open Brain setup** (MCP server config, capture scripts, or import recipes) with the Floo `DATABASE_URL`. Keep every other setting, including your embedding provider and key, as it was.

**2. Keep the Floo key in the environment, not in files:**

```bash
export FLOO_KEY="your-floo-api-key"
export DATABASE_URL="your-floo-postgres-connection-string"
```

✅ **Done when:** Your MCP client connects and lists the usual Open Brain tools (`search_thoughts`, `list_thoughts`, `thought_stats`, `capture_thought`) against the new database.

## Expected Outcome

Capture a test thought through your normal Open Brain client, then verify it landed in Floo Postgres:

```bash
psql "$DATABASE_URL" -c "select id, left(content, 60) as content, embedding is not null as has_embedding, created_at from thoughts order by created_at desc limit 5;"
```

You should see the test thought as a row with `has_embedding` = `t`. Asking your MCP-connected AI "Use the Open Brain search_thoughts tool to find my test thought" should return it through `match_thoughts()`.

## Troubleshooting

**Issue: `ERROR: could not open extension control file ... vector`**
Solution: pgvector is not available on this database, so this recipe cannot work as written. Stop, do not work around it by dropping the `embedding` column, and keep the brain on a Postgres that supports pgvector.

**Issue: "permission denied for table thoughts" or connection refused**
Solution: You are probably still pointing at the old Supabase project, or `DATABASE_URL` is not the Floo connection string. This schema creates no Supabase `service_role` grants because Floo Postgres has no `service_role`; check which database your MCP setup actually connects to.

**Issue: Capture works but search returns nothing**
Solution: Check that the captured row has a non-null `embedding` (see Expected Outcome) and that your embedding model outputs 1536 dimensions, matching `vector(1536)` in `schema.sql`. If you use a different model, change both `vector(1536)` occurrences before the first run, as in the [Local Ollama Embeddings recipe](../local-ollama-embeddings/).

**Issue: Duplicate thoughts are created instead of merged**
Solution: Confirm the unique fingerprint index exists with `\d thoughts` in psql. `upsert_thought()` only merges when `idx_thoughts_fingerprint` is present and the content normalizes to the same fingerprint.
