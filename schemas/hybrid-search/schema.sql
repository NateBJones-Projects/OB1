-- ============================================================
-- Hybrid search: vector + full-text fused by reciprocal rank
--
-- Adds one function, search_thoughts_hybrid, that runs two searches
-- over public.thoughts and merges them:
--
--   vector arm  cosine distance (<=>) on the 1536-dimension embedding,
--               the same operator and dimension as the stock
--               match_thoughts function. Uses your existing HNSW index.
--   text arm    to_tsvector('simple', coalesce(content, '')) matched
--               against websearch_to_tsquery('simple', query_text),
--               the same expression the enhanced-thoughts GIN index
--               (idx_thoughts_content_tsvector) is built on.
--
-- Fusion is reciprocal rank fusion (RRF) with equal arm weights:
--   fused_score = 1 / (60 + vector_rank) + 1 / (60 + text_rank)
-- where an arm that did not return the row contributes nothing.
-- Ties break on the better (lower) single-arm rank, then the newer
-- created_at, then the id, so the same inputs always give the same
-- order. Fusion only reorders what the arms found; it never adds a row.
--
-- Rules applied to every call:
--   * Restricted rows never appear. A row is restricted when EITHER
--     the sensitivity_tier column OR metadata->>'sensitivity_tier' is
--     'restricted' (compared trimmed and case-insensitively). A NULL
--     tier counts as 'standard', the same rule the enhanced-thoughts
--     read paths use (its column defaults to 'standard').
--   * Superseded rows rank lower, never disappear. When the optional
--     schemas/provenance-chains column public.thoughts.supersedes
--     exists, a row that some other non-restricted row supersedes has
--     its fused score multiplied by 0.8. The column is detected AT
--     CALL TIME from the catalog and read through dynamic SQL, so this
--     function installs and runs with or without provenance-chains,
--     and starts downranking as soon as you install it (no re-run).
--
-- Prerequisites: the base thoughts table (docs/01-getting-started.md)
-- and schemas/enhanced-thoughts (sensitivity_tier, type, source_type,
-- importance columns and the tsvector GIN index).
--
-- This file creates no index and changes no existing column or
-- function. Safe to run more than once.
-- ============================================================

-- The vector type and <=> operator live in the "extensions" schema on
-- Supabase; the function signature below needs them to resolve.
SET search_path TO public, extensions;

-- ------------------------------------------------------------
-- 1. Prerequisite check: stop with a clear message rather than install
--    a function that cannot enforce the restricted-tier rule.
-- ------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.thoughts') IS NULL THEN
    RAISE EXCEPTION 'hybrid-search: public.thoughts not found. Complete docs/01-getting-started.md first.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'thoughts'
      AND column_name = 'sensitivity_tier'
  ) THEN
    RAISE EXCEPTION 'hybrid-search: public.thoughts.sensitivity_tier not found. Apply schemas/enhanced-thoughts first.';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. The function
--
-- filters (jsonb object, default '{}'). Reserved keys:
--   start_date      ISO 8601; keep rows with created_at >= start_date
--   end_date        ISO 8601; keep rows with created_at <= end_date
--   min_similarity  0..1; vector-arm rows below this cosine similarity
--                   are dropped (default 0, keep the arm's top rows)
--   arm_depth       rows each arm contributes to fusion
--                   (default max(match_count * 4, 50), range 1..1000)
--   ef_search       hnsw.ef_search for this call (default 200, never
--                   below arm_depth, at most 1000)
--   exclude_restricted  accepted and ignored: restricted rows are
--                   always excluded
-- Every other key is a metadata containment filter (metadata @> ...),
-- exactly like the stock match_thoughts "filter" argument.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.search_thoughts_hybrid(
  query_text       text,
  query_embedding  vector(1536) DEFAULT NULL,
  match_count      int          DEFAULT 10,
  filters          jsonb        DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  id                uuid,
  content           text,
  type              text,
  source_type       text,
  importance        smallint,
  sensitivity_tier  text,
  metadata          jsonb,
  created_at        timestamptz,
  fused_score       double precision,
  vector_rank       integer,
  text_rank         integer,
  similarity        double precision,
  text_score        real,
  superseded_by     uuid
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  c_rrf_k        constant double precision := 60;
  c_supersede    constant double precision := 0.8;
  v_filters      jsonb := coalesce(filters, '{}'::jsonb);
  v_count        int;
  v_depth        int;
  v_ef           int;
  v_min_sim      double precision;
  v_start        timestamptz;
  v_end          timestamptz;
  v_meta         jsonb;
  v_query        text := btrim(coalesce(query_text, ''));
  v_phrase       text;
  v_tsq          tsquery;
  v_vec_ids      uuid[] := ARRAY[]::uuid[];
  v_vec_sims     double precision[] := ARRAY[]::double precision[];
  v_txt_ids      uuid[] := ARRAY[]::uuid[];
  v_txt_scores   real[] := ARRAY[]::real[];
  v_all_ids      uuid[];
  v_superseders  jsonb := '{}'::jsonb;
  v_ef_prev      text;
  v_ef_set       boolean := false;
BEGIN
  IF jsonb_typeof(v_filters) <> 'object' THEN
    RAISE EXCEPTION 'search_thoughts_hybrid: filters must be a JSON object';
  END IF;

  v_count := least(greatest(coalesce(match_count, 10), 1), 100);
  v_depth := least(greatest(
    coalesce((v_filters->>'arm_depth')::int, greatest(v_count * 4, 50)), 1), 1000);
  v_ef := least(greatest(coalesce((v_filters->>'ef_search')::int, 200), v_depth), 1000);
  v_min_sim := coalesce((v_filters->>'min_similarity')::double precision, 0);
  v_start := CASE WHEN nullif(v_filters->>'start_date', '') IS NOT NULL
                  THEN (v_filters->>'start_date')::timestamptz END;
  v_end := CASE WHEN nullif(v_filters->>'end_date', '') IS NOT NULL
                THEN (v_filters->>'end_date')::timestamptz END;
  v_meta := v_filters - 'start_date' - 'end_date' - 'min_similarity'
                      - 'arm_depth' - 'ef_search' - 'exclude_restricted';

  -- Tuning only. Raise hnsw.ef_search for this call and put the
  -- caller's value back before returning. (A "SET hnsw.ef_search"
  -- clause on the function itself cannot be used: on Supabase the
  -- installing role is not a superuser and the setting may not be
  -- registered yet, so CREATE FUNCTION would be refused.) If the
  -- setting cannot be changed, the search runs with the current value.
  v_ef_prev := current_setting('hnsw.ef_search', true);
  BEGIN
    PERFORM set_config('hnsw.ef_search', v_ef::text, true);
    v_ef_set := true;
  EXCEPTION WHEN OTHERS THEN
    v_ef_set := false;
  END;

  -- ---------------- vector arm ----------------
  -- The inner ORDER BY ... LIMIT is kept bare so the planner can use
  -- the HNSW index; filters run inside it, the threshold outside it.
  IF query_embedding IS NOT NULL THEN
    SELECT coalesce(array_agg(n.tid ORDER BY n.dist, n.tid), ARRAY[]::uuid[]),
           coalesce(array_agg(1 - n.dist ORDER BY n.dist, n.tid), ARRAY[]::double precision[])
      INTO v_vec_ids, v_vec_sims
      FROM (
        SELECT t.id AS tid, (t.embedding <=> query_embedding)::double precision AS dist
          FROM public.thoughts t
         WHERE t.embedding IS NOT NULL
           AND lower(btrim(coalesce(t.sensitivity_tier, 'standard'))) <> 'restricted'
           AND lower(btrim(coalesce(t.metadata->>'sensitivity_tier', 'standard'))) <> 'restricted'
           AND (v_meta = '{}'::jsonb OR t.metadata @> v_meta)
           AND (v_start IS NULL OR t.created_at >= v_start)
           AND (v_end IS NULL OR t.created_at <= v_end)
         ORDER BY t.embedding <=> query_embedding
         LIMIT v_depth
      ) n
     WHERE 1 - n.dist >= v_min_sim;
  END IF;

  -- ---------------- text arm ----------------
  -- websearch_to_tsquery: every word must appear ("quoted phrases",
  -- OR and -not are supported). Rows containing the query as one
  -- contiguous phrase rank first, then by ts_rank_cd.
  IF v_query <> '' THEN
    v_tsq := websearch_to_tsquery('simple', v_query);
    v_phrase := lower(btrim(replace(v_query, '"', '')));
    IF numnode(v_tsq) > 0 THEN
      SELECT coalesce(array_agg(m.tid ORDER BY m.ord), ARRAY[]::uuid[]),
             coalesce(array_agg(m.score ORDER BY m.ord), ARRAY[]::real[])
        INTO v_txt_ids, v_txt_scores
        FROM (
          SELECT h.tid, h.score,
                 row_number() OVER (
                   ORDER BY h.exact DESC, h.score DESC, h.created DESC, h.tid
                 ) AS ord
            FROM (
              SELECT t.id AS tid,
                     t.created_at AS created,
                     ts_rank_cd(to_tsvector('simple', coalesce(t.content, '')), v_tsq) AS score,
                     (v_phrase <> '' AND strpos(lower(t.content), v_phrase) > 0) AS exact
                FROM public.thoughts t
               WHERE to_tsvector('simple', coalesce(t.content, '')) @@ v_tsq
                 AND lower(btrim(coalesce(t.sensitivity_tier, 'standard'))) <> 'restricted'
                 AND lower(btrim(coalesce(t.metadata->>'sensitivity_tier', 'standard'))) <> 'restricted'
                 AND (v_meta = '{}'::jsonb OR t.metadata @> v_meta)
                 AND (v_start IS NULL OR t.created_at >= v_start)
                 AND (v_end IS NULL OR t.created_at <= v_end)
            ) h
        ) m
       WHERE m.ord <= v_depth;
    END IF;
  END IF;

  v_all_ids := ARRAY(SELECT DISTINCT x FROM unnest(v_vec_ids || v_txt_ids) AS x);
  IF cardinality(v_all_ids) = 0 THEN
    IF v_ef_set THEN
      BEGIN
        PERFORM set_config('hnsw.ef_search', coalesce(v_ef_prev, '40'), true);
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END IF;
    RETURN;
  END IF;

  -- ---------------- supersession (optional column) ----------------
  -- Detected per call. Dynamic SQL keeps this function valid when
  -- schemas/provenance-chains is not installed.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.thoughts'::regclass
       AND a.attname = 'supersedes'
       AND a.atttypid = 'uuid'::regtype
       AND a.attnum > 0
       AND NOT a.attisdropped
  ) THEN
    EXECUTE $q$
      SELECT coalesce(jsonb_object_agg(x.target::text, x.newer::text), '{}'::jsonb)
        FROM (
          SELECT DISTINCT ON (s.supersedes) s.supersedes AS target, s.id AS newer
            FROM public.thoughts s
           WHERE s.supersedes = ANY($1)
             AND s.id <> s.supersedes
             AND lower(btrim(coalesce(s.sensitivity_tier, 'standard'))) <> 'restricted'
             AND lower(btrim(coalesce(s.metadata->>'sensitivity_tier', 'standard'))) <> 'restricted'
           ORDER BY s.supersedes, s.created_at DESC, s.id
        ) x
    $q$ INTO v_superseders USING v_all_ids;
  END IF;

  -- ---------------- fusion ----------------
  RETURN QUERY
  WITH vec AS (
    SELECT u.vid, u.ord::int AS vrank, v_vec_sims[u.ord::int] AS vsim
      FROM unnest(v_vec_ids) WITH ORDINALITY AS u(vid, ord)
  ),
  txt AS (
    SELECT u.wid, u.ord::int AS xrank, v_txt_scores[u.ord::int] AS xscore
      FROM unnest(v_txt_ids) WITH ORDINALITY AS u(wid, ord)
  ),
  fused AS (
    SELECT coalesce(vec.vid, txt.wid) AS fid,
           vec.vrank, txt.xrank, vec.vsim, txt.xscore,
           coalesce(1.0::double precision / (c_rrf_k + vec.vrank), 0)
             + coalesce(1.0::double precision / (c_rrf_k + txt.xrank), 0) AS base_score,
           least(coalesce(vec.vrank, 2147483647), coalesce(txt.xrank, 2147483647)) AS best_rank
      FROM vec FULL OUTER JOIN txt ON vec.vid = txt.wid
  ),
  scored AS (
    SELECT f.*,
           (v_superseders->>f.fid::text)::uuid AS newer_id,
           f.base_score * CASE WHEN v_superseders ? f.fid::text THEN c_supersede ELSE 1 END
             AS final_score
      FROM fused f
  )
  SELECT t.id, t.content, t.type, t.source_type, t.importance,
         t.sensitivity_tier, t.metadata, t.created_at,
         s.final_score, s.vrank, s.xrank, s.vsim, s.xscore, s.newer_id
    FROM scored s
    JOIN public.thoughts t ON t.id = s.fid
   -- Re-checked here so no row can slip through on a later change.
   WHERE lower(btrim(coalesce(t.sensitivity_tier, 'standard'))) <> 'restricted'
     AND lower(btrim(coalesce(t.metadata->>'sensitivity_tier', 'standard'))) <> 'restricted'
   ORDER BY s.final_score DESC, s.best_rank ASC, t.created_at DESC, t.id ASC
   LIMIT v_count;

  -- RETURN QUERY has already run the query; restore the setting.
  IF v_ef_set THEN
    BEGIN
      PERFORM set_config('hnsw.ef_search', coalesce(v_ef_prev, '40'), true);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
END;
$fn$;

COMMENT ON FUNCTION public.search_thoughts_hybrid(text, vector, int, jsonb) IS
  'Hybrid search: vector (cosine) and full-text (simple tsvector) arms fused by reciprocal rank (k=60, equal weights). Excludes restricted rows; downranks superseded rows x0.8 when provenance-chains is installed. filters: start_date, end_date, min_similarity, arm_depth, ef_search; other keys are metadata containment.';

-- ------------------------------------------------------------
-- 3. Permissions: service_role only. Supabase grants EXECUTE on new
--    public functions to anon and authenticated by default; take it
--    back so the publishable key cannot read the brain.
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.search_thoughts_hybrid(text, vector, int, jsonb) FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION public.search_thoughts_hybrid(text, vector, int, jsonb) FROM %I', r);
    END IF;
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION public.search_thoughts_hybrid(text, vector, int, jsonb) TO service_role;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
