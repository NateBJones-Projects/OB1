-- ============================================================================
-- Thought tombstones: a deleted thought cannot be silently re-imported
-- ============================================================================
--
-- What this adds:
--   * public.thought_tombstones          append-only record of deleted thoughts
--                                         (thought id + content fingerprint,
--                                         never the content itself)
--   * public.thought_content_fingerprint(text)
--                                         the SAME normalisation upsert_thought
--                                         uses, in one place
--   * public.tombstone_thought(uuid, text)
--                                         records the tombstone(s) and removes the
--                                         thought in one transaction
--   * public.thought_is_tombstoned(text) is this fingerprint barred?
--   * public.clear_tombstone(text, text) the explicit way back (soft clear)
--   * trg_thoughts_tombstone_barrier      BEFORE INSERT / UPDATE OF content
--                                         trigger on public.thoughts that refuses
--                                         a barred fingerprint. INSTALLS DISABLED.
--
-- Rules this schema keeps:
--   1. Tombstones only grow. Rows are never removed from thought_tombstones;
--      clear_tombstone stamps cleared_at instead, and an append-only guard
--      trigger refuses any other change.
--   2. A restore is a new capture (a new thought id) after clear_tombstone.
--      A tombstoned thought id stays barred for good, even after a clear.
--   3. The barrier on public.thoughts is a write-path change, so it ships
--      switched off. Re-running this file never enables or disables it: the
--      trigger is created (and immediately disabled) only when it does not
--      exist yet. Logic changes ship through CREATE OR REPLACE FUNCTION, which
--      leaves the trigger's enabled/disabled state untouched.
--   4. Reasons are short content-free codes (^[a-z][a-z0-9._-]{0,63}$), so a
--      tombstone can never carry the deleted text back in.
--
-- Prerequisites: public.thoughts with a content_fingerprint column (Open Brain
-- getting-started step 2.6, or schemas/enhanced-thoughts). Works with or
-- without schemas/delete-guard: tombstone_thought removes exactly one row per
-- call, well under that guard's per-statement limit, and touches none of its
-- objects.
--
-- Idempotent and additive: CREATE ... IF NOT EXISTS, CREATE OR REPLACE
-- FUNCTION, create-if-missing triggers. No column on public.thoughts changes.
-- ============================================================================

-- ─── 0. Precheck (fail closed) ──────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.thoughts') IS NULL THEN
    RAISE EXCEPTION 'thought-tombstones: public.thoughts does not exist. Complete the Open Brain getting-started guide first.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'public.thoughts'::regclass
       AND attname = 'content_fingerprint'
       AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'thought-tombstones: public.thoughts.content_fingerprint is missing. Run getting-started step 2.6 (or schemas/enhanced-thoughts) first.';
  END IF;
END
$$;

-- ─── 1. Table ───────────────────────────────────────────────────────────────
-- One row per (thought id, fingerprint) pair. A single deletion can write up
-- to three kinds of row, named in fingerprint_source:
--   'content'  fingerprint computed from the row's content at deletion time
--   'stored'   the row's content_fingerprint column, when it differs (stale
--              or written by another scheme)
--   'original' each pre-edit fingerprint in metadata.original_fingerprints[]
-- All of them bar a re-import; keeping every pair means neither axis is lost.
CREATE TABLE IF NOT EXISTS public.thought_tombstones (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  thought_id          uuid        NOT NULL,
  content_fingerprint text        NOT NULL
                       CHECK (char_length(content_fingerprint) BETWEEN 1 AND 256),
  fingerprint_source  text        NOT NULL DEFAULT 'content'
                       CHECK (fingerprint_source IN ('content', 'stored', 'original')),
  deleted_at          timestamptz NOT NULL DEFAULT now(),
  reason              text        NOT NULL
                       CHECK (reason ~ '^[a-z][a-z0-9._-]{0,63}$'),
  cleared_at          timestamptz,
  cleared_reason      text
                       CHECK (cleared_reason IS NULL OR cleared_reason ~ '^[a-z][a-z0-9._-]{0,63}$'),
  CONSTRAINT thought_tombstones_clear_pair
    CHECK ((cleared_at IS NULL) = (cleared_reason IS NULL))
);

-- One ACTIVE row per (thought id, fingerprint). Partial, so a pair that was
-- cleared can be barred again by a fresh row instead of being silently
-- skipped by ON CONFLICT DO NOTHING.
CREATE UNIQUE INDEX IF NOT EXISTS thought_tombstones_active_pair_uq
  ON public.thought_tombstones (thought_id, content_fingerprint)
  WHERE cleared_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_thought_tombstones_active_fp
  ON public.thought_tombstones (content_fingerprint)
  WHERE cleared_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_thought_tombstones_thought_id
  ON public.thought_tombstones (thought_id);

COMMENT ON TABLE public.thought_tombstones IS
  'Append-only barrier: fingerprints (never content) of deleted thoughts. Rows are never removed; clear_tombstone stamps cleared_at. A tombstoned thought id stays barred after a clear.';

-- ─── 2. Append-only guard on the tombstone table ────────────────────────────
-- Refuses any row removal, and any UPDATE other than the one-way soft clear
-- (cleared_at / cleared_reason going from NULL to a value, nothing else
-- changing). This guard is always on; re-running this file re-asserts it.
CREATE OR REPLACE FUNCTION public.thought_tombstones_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'thought_tombstones is append-only: use public.clear_tombstone(fingerprint, reason) instead of removing rows'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.cleared_at IS NULL
     AND NEW.cleared_at IS NOT NULL
     AND NEW.cleared_reason IS NOT NULL
     AND NEW.id = OLD.id
     AND NEW.thought_id = OLD.thought_id
     AND NEW.content_fingerprint = OLD.content_fingerprint
     AND NEW.fingerprint_source = OLD.fingerprint_source
     AND NEW.deleted_at = OLD.deleted_at
     AND NEW.reason = OLD.reason THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'thought_tombstones is append-only: the only permitted change is a one-way clear via public.clear_tombstone'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_thought_tombstones_append_only ON public.thought_tombstones;
CREATE TRIGGER trg_thought_tombstones_append_only
  BEFORE UPDATE OR DELETE ON public.thought_tombstones
  FOR EACH ROW
  EXECUTE FUNCTION public.thought_tombstones_append_only();

-- ─── 3. Fingerprint helper ──────────────────────────────────────────────────
-- Byte-for-byte the expression upsert_thought uses (getting-started step 2.6
-- and schemas/enhanced-thoughts): collapse whitespace runs to one space, trim,
-- lowercase, SHA-256 of the UTF-8 bytes, hex. If upsert_thought's
-- normalisation ever changes, change it here too.
CREATE OR REPLACE FUNCTION public.thought_content_fingerprint(p_content text)
RETURNS text
LANGUAGE sql
STABLE
STRICT
PARALLEL SAFE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT encode(sha256(convert_to(
    lower(trim(regexp_replace(p_content, '\s+', ' ', 'g'))),
    'UTF8'
  )), 'hex');
$$;

-- ─── 4. Barrier check ───────────────────────────────────────────────────────
-- True when an uncleared tombstone carries this fingerprint. NULL/empty input
-- returns false (there is nothing to match).
CREATE OR REPLACE FUNCTION public.thought_is_tombstoned(p_fingerprint text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.thought_tombstones tt
     WHERE tt.content_fingerprint = p_fingerprint
       AND tt.cleared_at IS NULL
  );
$$;

-- ─── 5. Candidate fingerprints for one row ─────────────────────────────────
-- content-derived, stored (when non-empty), and each well-formed 64-hex entry
-- of metadata.original_fingerprints[]. Distinct, sorted (stable lock order).
CREATE OR REPLACE FUNCTION public.thought_tombstone_candidate_fps(
  p_content text,
  p_stored text,
  p_metadata jsonb
)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(DISTINCT fp ORDER BY fp), ARRAY[]::text[])
    FROM (
      SELECT public.thought_content_fingerprint(p_content) AS fp
      UNION ALL
      SELECT NULLIF(p_stored, '')
      UNION ALL
      SELECT e.value
        FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p_metadata -> 'original_fingerprints') = 'array'
                    THEN p_metadata -> 'original_fingerprints'
                    ELSE '[]'::jsonb END
             ) AS e(value)
       WHERE e.value ~ '^[0-9a-f]{64}$'
    ) s
   WHERE fp IS NOT NULL;
$$;

-- ─── 6. Tombstone + remove, one transaction ─────────────────────────────────
-- Returns jsonb:
--   {"status":"tombstoned", "thought_id", "fingerprints":[...],
--    "other_rows_with_fingerprint": n}
--   {"status":"already_tombstoned", "thought_id", "fingerprints":[...]}
--     when the id is gone but a tombstone for it exists (safe to retry)
-- Raises SQLSTATE P0002 (no_data_found) when the id never existed (or was
-- removed without a tombstone), and 22023 for a bad reason or NULL id.
--
-- Concurrency: an exclusive transaction-level advisory lock is taken on every
-- fingerprint BEFORE the row lock. The barrier trigger takes the shared form
-- of the same lock, in the same order, so a concurrent insert of the same text
-- waits for this transaction and then sees the committed tombstone.
CREATE OR REPLACE FUNCTION public.tombstone_thought(p_thought_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_content   text;
  v_stored    text;
  v_metadata  jsonb;
  v_fps       text[];
  v_fp        text;
  v_existing  text[];
  v_deleted   integer;
  v_others    integer;
BEGIN
  IF p_thought_id IS NULL THEN
    RAISE EXCEPTION 'tombstone_thought: thought id is required' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR p_reason !~ '^[a-z][a-z0-9._-]{0,63}$' THEN
    RAISE EXCEPTION 'tombstone_thought: reason must be a short content-free code matching ^[a-z][a-z0-9._-]{0,63}$ (for example user-request)'
      USING ERRCODE = '22023';
  END IF;

  -- Unlocked read, only to learn which fingerprints to lock.
  SELECT t.content, t.content_fingerprint, t.metadata
    INTO v_content, v_stored, v_metadata
    FROM public.thoughts t
   WHERE t.id = p_thought_id;

  IF NOT FOUND THEN
    SELECT array_agg(tt.content_fingerprint ORDER BY tt.content_fingerprint)
      INTO v_existing
      FROM public.thought_tombstones tt
     WHERE tt.thought_id = p_thought_id;
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object(
        'status', 'already_tombstoned',
        'thought_id', p_thought_id,
        'fingerprints', to_jsonb(v_existing)
      );
    END IF;
    RAISE EXCEPTION 'tombstone_thought: no thought with id % (and no tombstone for it)', p_thought_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Lock every candidate fingerprint (exclusive), then the row.
  v_fps := public.thought_tombstone_candidate_fps(v_content, v_stored, v_metadata);
  FOREACH v_fp IN ARRAY v_fps LOOP
    PERFORM pg_advisory_xact_lock(hashtext('thought_tombstones'), hashtext(v_fp));
  END LOOP;

  SELECT t.content, t.content_fingerprint, t.metadata
    INTO v_content, v_stored, v_metadata
    FROM public.thoughts t
   WHERE t.id = p_thought_id
     FOR UPDATE;

  IF NOT FOUND THEN
    -- Removed between the two reads by another transaction.
    SELECT array_agg(tt.content_fingerprint ORDER BY tt.content_fingerprint)
      INTO v_existing
      FROM public.thought_tombstones tt
     WHERE tt.thought_id = p_thought_id;
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object(
        'status', 'already_tombstoned',
        'thought_id', p_thought_id,
        'fingerprints', to_jsonb(v_existing)
      );
    END IF;
    RAISE EXCEPTION 'tombstone_thought: thought % was removed concurrently without a tombstone', p_thought_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Recompute from the locked row; lock anything new (re-locking is a no-op).
  v_fps := public.thought_tombstone_candidate_fps(v_content, v_stored, v_metadata);
  IF v_fps IS NULL OR cardinality(v_fps) = 0 THEN
    RAISE EXCEPTION 'tombstone_thought: could not derive a fingerprint for thought %; nothing was removed', p_thought_id
      USING ERRCODE = 'P0001';
  END IF;
  FOREACH v_fp IN ARRAY v_fps LOOP
    PERFORM pg_advisory_xact_lock(hashtext('thought_tombstones'), hashtext(v_fp));
  END LOOP;

  -- Record: content first, then stored (if different), then pre-edit ones.
  IF v_content IS NOT NULL THEN
    INSERT INTO public.thought_tombstones (thought_id, content_fingerprint, fingerprint_source, reason)
    VALUES (p_thought_id, public.thought_content_fingerprint(v_content), 'content', p_reason)
    ON CONFLICT (thought_id, content_fingerprint) WHERE cleared_at IS NULL DO NOTHING;
  END IF;
  IF v_stored IS NOT NULL AND v_stored <> '' THEN
    INSERT INTO public.thought_tombstones (thought_id, content_fingerprint, fingerprint_source, reason)
    VALUES (p_thought_id, v_stored, 'stored', p_reason)
    ON CONFLICT (thought_id, content_fingerprint) WHERE cleared_at IS NULL DO NOTHING;
  END IF;
  INSERT INTO public.thought_tombstones (thought_id, content_fingerprint, fingerprint_source, reason)
  SELECT p_thought_id, f, 'original', p_reason
    FROM unnest(v_fps) AS f
  ON CONFLICT (thought_id, content_fingerprint) WHERE cleared_at IS NULL DO NOTHING;

  -- Remove exactly this one row.
  DELETE FROM public.thoughts WHERE id = p_thought_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> 1 THEN
    RAISE EXCEPTION 'tombstone_thought: expected to remove 1 row for %, removed %; rolled back', p_thought_id, v_deleted
      USING ERRCODE = 'P0001';
  END IF;

  -- Other remaining rows that already share a barred fingerprint (for example a
  -- duplicate written before this schema existed). They are left alone and
  -- reported so the caller can decide.
  SELECT count(*) INTO v_others
    FROM public.thoughts t
   WHERE t.content_fingerprint = ANY (v_fps);

  RETURN jsonb_build_object(
    'status', 'tombstoned',
    'thought_id', p_thought_id,
    'fingerprints', to_jsonb(v_fps),
    'other_rows_with_fingerprint', v_others
  );
END;
$$;

-- ─── 7. Clear (the explicit way back) ───────────────────────────────────────
-- Stamps cleared_at / cleared_reason on every uncleared tombstone with this
-- fingerprint and returns how many were cleared (0 = nothing was barred; a
-- no-op). The rows stay; the thought id stays barred. A restore is then a new
-- capture, which mints a new thought id.
-- SECURITY DEFINER because service_role has no UPDATE grant on the table; the
-- append-only trigger still limits what the update can change.
CREATE OR REPLACE FUNCTION public.clear_tombstone(p_fingerprint text, p_reason text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_fingerprint IS NULL OR p_fingerprint = '' THEN
    RAISE EXCEPTION 'clear_tombstone: fingerprint is required' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR p_reason !~ '^[a-z][a-z0-9._-]{0,63}$' THEN
    RAISE EXCEPTION 'clear_tombstone: reason must be a short content-free code matching ^[a-z][a-z0-9._-]{0,63}$'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.thought_tombstones tt
     SET cleared_at = now(),
         cleared_reason = p_reason
   WHERE tt.content_fingerprint = p_fingerprint
     AND tt.cleared_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ─── 8. Barrier trigger function ────────────────────────────────────────────
-- INSERT: refuses when the fingerprint computed from NEW.content, or a
--   caller-supplied NEW.content_fingerprint, is tombstoned, or when NEW.id is
--   a tombstoned thought id (cleared or not: a restore must be a new id).
-- UPDATE OF content: refuses only when the content actually changes into a
--   tombstoned fingerprint. Metadata-only updates are never checked.
-- Refusal SQLSTATE is PT409 (PostgREST answers HTTP 409). It is deliberately
-- NOT unique_violation, which upsert_thought catches and turns into a merge.
-- SECURITY DEFINER so the check can read thought_tombstones whatever role
-- writes the thought.
CREATE OR REPLACE FUNCTION public.thoughts_tombstone_barrier()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_fps text[] := ARRAY[]::text[];
  v_fp  text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.content IS NOT DISTINCT FROM OLD.content THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.thought_tombstones tt WHERE tt.thought_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'Refused: thought id % was tombstoned. A restore must be a new capture with a new id.', NEW.id
        USING ERRCODE = 'PT409';
    END IF;
    IF NEW.content_fingerprint IS NOT NULL AND NEW.content_fingerprint <> '' THEN
      v_fps := v_fps || NEW.content_fingerprint;
    END IF;
  ELSE
    RETURN NEW;
  END IF;

  IF NEW.content IS NOT NULL THEN
    v_fps := v_fps || public.thought_content_fingerprint(NEW.content);
  END IF;

  -- Distinct and sorted, the same lock order tombstone_thought uses, so the
  -- two can never deadlock on each other's advisory locks.
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::text[])
    INTO v_fps
    FROM unnest(v_fps) AS u(x);

  FOREACH v_fp IN ARRAY v_fps LOOP
    -- Wait for any in-flight tombstone_thought on this fingerprint, then read
    -- with a fresh snapshot (VOLATILE function, READ COMMITTED).
    PERFORM pg_advisory_xact_lock_shared(hashtext('thought_tombstones'), hashtext(v_fp));
    IF EXISTS (
      SELECT 1
        FROM public.thought_tombstones tt
       WHERE tt.content_fingerprint = v_fp
         AND tt.cleared_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Refused: this content matches a deleted (tombstoned) thought, fingerprint %. Clear it first with public.clear_tombstone(fingerprint, reason) if the re-capture is intended.', v_fp
        USING ERRCODE = 'PT409';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

-- ─── 9. Barrier trigger: create once, DISABLED; never touch it again ────────
-- Re-running this file leaves an existing trigger exactly as the installer
-- left it (enabled or disabled). Turn it on / off with the two statements in
-- the README.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.thoughts'::regclass
       AND tgname = 'trg_thoughts_tombstone_barrier'
       AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_thoughts_tombstone_barrier
      BEFORE INSERT OR UPDATE OF content ON public.thoughts
      FOR EACH ROW
      EXECUTE FUNCTION public.thoughts_tombstone_barrier();
    ALTER TABLE public.thoughts DISABLE TRIGGER trg_thoughts_tombstone_barrier;
  END IF;
END
$$;

-- ─── 10. Permissions ─────────────────────────────────────────────────────────
-- Table: service_role reads and inserts; nobody gets UPDATE or row removal
-- (clear_tombstone is SECURITY DEFINER). anon/authenticated are revoked
-- explicitly because Supabase default privileges grant them new objects, and
-- REVOKE ... FROM PUBLIC does not remove role-specific grants. RLS is enabled
-- with no policy (default deny); service_role keeps access via BYPASSRLS. Not
-- FORCEd, so the SECURITY DEFINER functions (running as the owner) still work.
ALTER TABLE public.thought_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thought_tombstones FROM PUBLIC;

REVOKE ALL ON FUNCTION public.thought_tombstones_append_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.thought_content_fingerprint(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.thought_is_tombstoned(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tombstone_thought(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.thought_tombstone_candidate_fps(text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.clear_tombstone(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.thoughts_tombstone_barrier() FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.thought_tombstones FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.thought_tombstones_append_only() FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.thought_content_fingerprint(text) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.thought_is_tombstoned(text) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.tombstone_thought(uuid, text) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.thought_tombstone_candidate_fps(text, text, jsonb) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.clear_tombstone(text, text) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.thoughts_tombstone_barrier() FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Older Supabase default privileges hand service_role ALL on new tables,
-- including statement-level wipes a row trigger never sees. Reset first.
REVOKE ALL ON public.thought_tombstones FROM service_role;
GRANT SELECT, INSERT ON public.thought_tombstones TO service_role;
GRANT EXECUTE ON FUNCTION public.thought_content_fingerprint(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.thought_is_tombstoned(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.tombstone_thought(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.thought_tombstone_candidate_fps(text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_tombstone(text, text) TO service_role;

-- Reload PostgREST's schema cache so the new functions are callable.
NOTIFY pgrst, 'reload schema';
