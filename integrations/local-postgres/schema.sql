-- Open Brain schema for LOCAL Postgres (no Supabase). TEMPLATE — `__DIM__` is
-- substituted with EMBEDDING_DIM by `npm run setup-db` (setup-db.mjs). Apply it
-- with that script (works for Docker and brew backends), not raw psql.
-- Mirrors docs/01-getting-started.md Steps 2.2/2.3/2.6, WITHOUT the Supabase-only
-- RLS + service_role blocks (Steps 2.4/2.5) — those depend on Supabase's auth.role().
-- Idempotent: safe to run more than once (same dim).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid() on older PG; harmless on PG14+

-- Thoughts table (guardrail: never alter/drop existing columns; adding is fine)
-- embedding is halfvec(__DIM__): gemini-embedding-001 returns 3072 dims, and pgvector's
-- HNSW index caps the `vector` type at 2000 dims — halfvec supports up to 4000.
CREATE TABLE IF NOT EXISTS thoughts (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  content text NOT NULL,
  embedding halfvec(__DIM__),
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS thoughts_embedding_idx ON thoughts USING hnsw (embedding halfvec_cosine_ops);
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
  query_embedding halfvec(__DIM__),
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

-- Write-time fingerprint (recipes/content-fingerprint-dedup Step 2b). upsert_thought
-- only dedups its own callers; a raw INSERT would leave content_fingerprint NULL and
-- escape the partial unique index. This sets it on every write path, with the SAME
-- normalization as upsert_thought, and recomputes on UPDATE only if content changed.
-- A raw INSERT of existing content now raises 23505 — use upsert_thought to merge.
CREATE OR REPLACE FUNCTION set_content_fingerprint()
RETURNS trigger AS $$
BEGIN
  IF NEW.content IS NOT NULL AND (
       NEW.content_fingerprint IS NULL
       OR (TG_OP = 'UPDATE' AND NEW.content IS DISTINCT FROM OLD.content)
     ) THEN
    NEW.content_fingerprint := encode(sha256(convert_to(
      lower(trim(regexp_replace(NEW.content, '\s+', ' ', 'g'))), 'UTF8')), 'hex');
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_content_fingerprint ON thoughts;
CREATE TRIGGER trg_set_content_fingerprint
  BEFORE INSERT OR UPDATE ON thoughts
  FOR EACH ROW EXECUTE FUNCTION set_content_fingerprint();
