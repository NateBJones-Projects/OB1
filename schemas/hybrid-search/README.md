# Hybrid Search (Vector + Full-Text, Reciprocal Rank Fusion)

> One SQL function that finds a thought whether you remember its meaning or its exact words.

## What It Does

Vector search finds "trouble resting at night" when the thought says "awake until 3am, insomnia again", but it can miss an exact phrase. Full-text search is the reverse. This schema adds `search_thoughts_hybrid`, which runs both searches and merges them with reciprocal rank fusion (RRF):

```text
fused_score = 1 / (60 + vector_rank) + 1 / (60 + text_rank)
```

An arm that did not return a row adds nothing for it. The two arms have equal weight. A row found by both arms usually beats a row found by one. Fusion only reorders rows the arms found; it never adds one.

Rules applied on every call:

- **Restricted rows never appear.** A row is excluded when either the `sensitivity_tier` column or `metadata->>'sensitivity_tier'` is `restricted` (trimmed, any letter case). A `NULL` tier counts as `standard`, the same rule the `schemas/enhanced-thoughts` read paths use (that column defaults to `standard`). Both places are checked, so a tier stored only in metadata still hides the row.
- **Superseded rows rank lower but stay visible.** When `schemas/provenance-chains` is installed, a row that another non-restricted row points at through `supersedes` has its fused score multiplied by 0.8, and `superseded_by` names the newest such row. The function checks for the column on every call and reads it through dynamic SQL. It installs and runs without provenance-chains, and starts downranking once you install it, with no re-run. Supersede edges in `thought_edges` (typed-reasoning-edges) are not read.
- **Ties are deterministic.** Equal fused scores go to the row with the better (lower) single-arm rank, then the newer `created_at`, then the `id`.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md)), including the `pgvector` extension and the HNSW index on `thoughts.embedding` from step 2.2
- [`schemas/enhanced-thoughts`](../enhanced-thoughts/) applied. It provides the `sensitivity_tier`, `type`, `source_type` and `importance` columns and the `idx_thoughts_content_tsvector` full-text index. The migration stops with a clear error if `sensitivity_tier` is missing.
- Optional: [`schemas/provenance-chains`](../provenance-chains/) for superseded-row downranking

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
HYBRID SEARCH -- CREDENTIAL TRACKER
--------------------------------------

SUPABASE (from your Open Brain setup)
  Project URL:           ____________
  Secret key:            ____________

--------------------------------------
```

## Steps

1. Open your Supabase dashboard and go to **SQL Editor → New query**.
2. Paste the full contents of [`schema.sql`](./schema.sql) and click **Run**. It is safe to run more than once.
3. Check that the function exists and only `service_role` can call it:

   ```sql
   SELECT has_function_privilege('service_role',
            'public.search_thoughts_hybrid(text, vector, int, jsonb)', 'EXECUTE') AS service_role_ok,
          has_function_privilege('anon',
            'public.search_thoughts_hybrid(text, vector, int, jsonb)', 'EXECUTE') AS anon_blocked_if_false;
   ```

4. Try a text-only search (no embedding needed):

   ```sql
   SELECT id, left(content, 60), fused_score, vector_rank, text_rank
   FROM search_thoughts_hybrid('your exact phrase here', NULL, 5);
   ```

5. Call it from an Edge Function or MCP server with the embedding of the same query:

   ```typescript
   const { data, error } = await supabase.rpc("search_thoughts_hybrid", {
     query_text: query,
     query_embedding: await embedText(query), // or null for text only
     match_count: 10,
     filters: { start_date: "2026-01-01", type: "decision" },
   });
   ```

### Function reference

```sql
search_thoughts_hybrid(
  query_text      text,
  query_embedding vector(1536) DEFAULT NULL,
  match_count     int          DEFAULT 10,    -- clamped to 1..100
  filters         jsonb        DEFAULT '{}'
)
```

Pass `NULL` as `query_embedding` to run the text arm only. Pass `''` as `query_text` to run the vector arm only. With neither, the result is empty.

`filters` keys:

| Key | Meaning |
| --- | --- |
| `start_date` | ISO 8601; keep rows with `created_at >= start_date` |
| `end_date` | ISO 8601; keep rows with `created_at <= end_date` |
| `min_similarity` | 0 to 1; drop vector-arm rows below this cosine similarity (default 0) |
| `arm_depth` | Rows each arm feeds into fusion (default `max(match_count * 4, 50)`, at most 1000) |
| `ef_search` | `hnsw.ef_search` for this call (default 200, raised to `arm_depth` if lower, at most 1000) |
| `exclude_restricted` | Accepted and ignored; restricted rows are always excluded |
| any other key | Metadata containment (`metadata @> {...}`), as in the stock `match_thoughts` `filter` |

Returned columns: `id`, `content`, `type`, `source_type`, `importance`, `sensitivity_tier`, `metadata`, `created_at`, `fused_score`, `vector_rank`, `text_rank`, `similarity` (cosine, vector arm), `text_score` (`ts_rank_cd`, text arm), `superseded_by`. A rank, similarity or text score is `NULL` when that arm did not return the row, so you can see why each row ranked where it did.

### The `hnsw.ef_search` setting

An HNSW index scan returns at most `hnsw.ef_search` rows (pgvector's default is 40), and filters such as dates, metadata and the restricted rule are applied after the scan. With the default, the vector arm could silently return fewer rows than `arm_depth`. At the start of each call the function raises `hnsw.ef_search` to 200 (never below `arm_depth`) with `set_config(..., true)`, and puts the previous value back before it returns. This is done inside the body rather than as a `SET` clause on the function, because Supabase refuses that clause when the installing role is not a superuser. The setting is tuning only. If a role is not allowed to change it, the search still runs with the session's current value and does not fail.

Trade-off: a higher value means better recall, especially with selective filters, but each vector search does more work, roughly in proportion to the value. Lower it per call with `{"ef_search": 64}` if latency matters more than recall. On pgvector 0.8 or later, `SET hnsw.iterative_scan = relaxed_order` in your session also helps heavily filtered searches; the function does not set it because older pgvector versions reject the setting.

### Indexes

This schema creates no index. It relies on two that should already exist: the HNSW index from the getting-started guide (step 2.2) and `idx_thoughts_content_tsvector` from enhanced-thoughts. The text arm uses exactly that index's expression, `to_tsvector('simple', coalesce(content, ''))`. If you never created the HNSW index, the vector arm still works but scans the whole table. Building an HNSW index on a large brain takes minutes and memory, so do it deliberately (the getting-started statement, run once), not from this file.

## Expected Outcome

- A function `public.search_thoughts_hybrid(text, vector, int, jsonb)` that `service_role` can execute and `anon` and `authenticated` cannot. It runs as `SECURITY INVOKER` with `search_path` pinned to `public, extensions, pg_temp`.
- A query that shares no words with the thought you want still finds it, through the vector arm. A query that is an exact phrase puts the row containing that phrase first, because the text arm ranks contiguous-phrase matches above scattered-word matches.
- No restricted row is returned, whatever the query.
- No table, column or index is added or changed.

## Troubleshooting

**Issue: `hybrid-search: public.thoughts.sensitivity_tier not found`**
Solution: Apply [`schemas/enhanced-thoughts`](../enhanced-thoughts/) first, then re-run this `schema.sql`. The function will not install without the tier column, because it could not keep restricted rows out.

**Issue: `type "vector" does not exist` when running the migration**
Solution: Enable pgvector (Database → Extensions → `vector`). The file sets `search_path` to `public, extensions` because Supabase installs pgvector into the `extensions` schema. If you installed it somewhere else, add that schema to the `SET search_path` line at the top.

**Issue: `permission denied for function search_thoughts_hybrid`**
Solution: Call it with the secret (service role) key, as your MCP server and Edge Functions already do. The publishable `anon` key is deliberately blocked, because `thoughts` holds your whole brain.

**Issue: an exact phrase returns nothing from the text arm**
Solution: The text arm uses the `simple` configuration with no stemming, and every word must appear, so `meeting` does not match `meetings`. Shorten the query, or put alternatives in with `OR` (`websearch_to_tsquery` syntax). The vector arm still answers when the text arm finds nothing.

**Issue: superseded rows are not downranked**
Solution: Downranking needs the `supersedes` column from [`schemas/provenance-chains`](../provenance-chains/), set on the newer row and pointing at the older one. A superseder that is itself restricted is ignored, so it cannot leak through the ranking.
