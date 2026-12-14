# Thought Tombstones

> Remember what you deleted, so a re-import cannot quietly bring it back.

## What It Does

Deleting a thought normally leaves no trace. The next time an importer, a sync job or a webhook replays the same source, the deleted text comes straight back. This schema adds a `thought_tombstones` table that records the content fingerprint of every thought you delete through `tombstone_thought`. It also adds an opt-in trigger on `thoughts` that refuses any new write whose content matches a tombstoned fingerprint.

The tombstone stores the fingerprint (a SHA-256 hash), never the text. Tombstones only grow. `clear_tombstone` is the deliberate way back, and a restore is a fresh capture after the clear.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md)), including step 2.6 (the `content_fingerprint` column and `upsert_thought`)
- Recommended: [Enhanced Thoughts](../enhanced-thoughts/) (its `upsert_thought` uses the same fingerprint)
- Optional: [Mass-Delete Guard](https://github.com/NateBJones-Projects/OB1/tree/main/schemas/delete-guard). This schema works with or without it (see Expected Outcome)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
THOUGHT TOMBSTONES -- CREDENTIAL TRACKER
--------------------------------------

SUPABASE (from your Open Brain setup)
  Project URL:           ____________
  Secret key:            ____________

--------------------------------------
```

## Steps

1. Open your Supabase dashboard and go to **SQL Editor**, then **New query**.
2. Paste the full contents of [`schema.sql`](./schema.sql) and click **Run**. It stops with a clear message if `thoughts.content_fingerprint` is missing. It is safe to run again later.
3. Check the install. The barrier trigger should exist and be disabled (`D`):

   ```sql
   SELECT tgname, tgenabled
     FROM pg_trigger
    WHERE tgrelid = 'public.thoughts'::regclass
      AND tgname = 'trg_thoughts_tombstone_barrier';
   ```

4. Delete thoughts through the new function instead of a plain delete. From SQL:

   ```sql
   SELECT public.tombstone_thought('<thought-uuid>', 'user-request');
   ```

   From an Edge Function (service role key):

   ```ts
   await supabase.rpc("tombstone_thought", {
     p_thought_id: id,
     p_reason: "user-request",
   });
   ```

5. Turn the barrier on when you are ready for writes to be refused. This is the one statement that turns it on:

   ```sql
   ALTER TABLE public.thoughts ENABLE TRIGGER trg_thoughts_tombstone_barrier;
   ```

   And this is the one statement that turns it off again:

   ```sql
   ALTER TABLE public.thoughts DISABLE TRIGGER trg_thoughts_tombstone_barrier;
   ```

   Re-running `schema.sql` never changes this setting. The trigger is created (and immediately disabled) only the first time. After that the installer leaves it exactly as you set it.

6. To deliberately bring a deleted thought back, clear its fingerprint, then capture it again as usual. It gets a new id:

   ```sql
   SELECT public.clear_tombstone('<fingerprint>', 'user-restore');
   ```

   `thought_content_fingerprint('<text>')` gives the fingerprint for a piece of text.

## Expected Outcome

After running the schema:

- **Table** `public.thought_tombstones`: `id`, `thought_id` (uuid), `content_fingerprint`, `fingerprint_source` (`content`, `stored` or `original`), `deleted_at`, `reason`, `cleared_at`, `cleared_reason`. RLS is on with no policy, and only `service_role` can read or insert. Nobody can update or remove rows directly: an append-only trigger allows only the one-way clear.
- **Functions** (all with a fixed empty `search_path`, revoked from `PUBLIC`, `anon` and `authenticated`, executable by `service_role`):

| Function | Returns | Security | Purpose |
| --- | --- | --- | --- |
| `tombstone_thought(p_thought_id uuid, p_reason text)` | `jsonb` | invoker | Records the tombstone(s) and removes the row in one transaction |
| `thought_is_tombstoned(p_fingerprint text)` | `boolean` | invoker | True when an uncleared tombstone has this fingerprint |
| `clear_tombstone(p_fingerprint text, p_reason text)` | `integer` | definer | Soft-clears every active tombstone with this fingerprint, returns the count (0 is a no-op) |
| `thought_content_fingerprint(p_content text)` | `text` | invoker | The same normalisation `upsert_thought` uses |

- **Trigger** `trg_thoughts_tombstone_barrier` on `public.thoughts` (`BEFORE INSERT OR UPDATE OF content`), installed **disabled**.

**What `tombstone_thought` does.** It locks the row and writes one tombstone row per fingerprint. The fingerprint is always computed from the current content, even when the stored `content_fingerprint` is empty or stale. It also records the stored value if that differs, and every pre-edit fingerprint in `metadata.original_fingerprints[]`. Then it deletes exactly that one row and returns `{"status":"tombstoned","thought_id":...,"fingerprints":[...],"other_rows_with_fingerprint":n}`. If anything fails, nothing is recorded and nothing is deleted.

- An id that is already gone but has a tombstone returns `{"status":"already_tombstoned",...}`, so retries are safe.
- An id that never existed raises SQLSTATE `P0002`. Check for it with `error.code === "P0002"` in a supabase-js caller.
- `reason` must be a short code such as `user-request` or `duplicate` (pattern `^[a-z][a-z0-9._-]{0,63}$`), so deleted text can never be stored in it. Anything else raises `22023`.

**What the barrier refuses (when enabled)**, always with SQLSTATE `PT409` (PostgREST answers 409):

- An INSERT whose content normalises to a tombstoned fingerprint. This covers `upsert_thought` and plain `INSERT`s that leave `content_fingerprint` empty, because the trigger computes the fingerprint from `content` itself.
- An INSERT that supplies a tombstoned `content_fingerprint`.
- An INSERT that reuses a tombstoned thought id, even after a clear. A restore is always a new id.
- An UPDATE that changes a thought's content into tombstoned text. Updates that leave the content unchanged (metadata, status, embedding) are never checked. The choice: yes, content-changing updates are refused, because the check is one hash and one indexed lookup.

The refusal code is deliberately not `unique_violation`, which `upsert_thought` catches and turns into a merge.

**With and without the mass-delete guard.** `tombstone_thought` deletes one row per call, so the delete guard's per-statement limit of 50 never trips. It does not read or write the guard's audit table. With the guard absent, nothing in this schema refers to it.

**Limits to know:**

- The match is on the exact normalised text (case, and runs of whitespace, are ignored). A reworded or partly edited copy is a different fingerprint and is not blocked.
- A plain delete (`DELETE ... WHERE id = ...`, or the `delete_thought` MCP tool as shipped) leaves no tombstone. Only `tombstone_thought` does.
- One refused row aborts the whole statement, so a multi-row `INSERT` with one tombstoned row fails entirely.
- Other existing rows that already share the fingerprint (old duplicates with an empty fingerprint column, say) are not deleted. `other_rows_with_fingerprint` counts those that have the fingerprint stored.
- With the barrier on, each inserted row holds a small advisory lock until its transaction ends. Bulk imports should commit every few hundred rows.
- Concurrent writes are serialised with advisory locks under the default `READ COMMITTED` isolation. A writer running at `REPEATABLE READ` or `SERIALIZABLE` that started before a tombstone committed may not see it.

## Troubleshooting

**Issue: `thought-tombstones: public.thoughts.content_fingerprint is missing`**
Solution: Run step 2.6 of the getting-started guide (or install [Enhanced Thoughts](../enhanced-thoughts/)), then run `schema.sql` again.

**Issue: a capture fails with `Refused: this content matches a deleted (tombstoned) thought` (SQLSTATE `PT409`, HTTP 409)**
Solution: The barrier is doing its job. If the re-capture is intended, run `SELECT public.clear_tombstone('<fingerprint from the message>', 'user-restore');` and capture again. To stop all refusals, run the `DISABLE TRIGGER` statement from step 5.

**Issue: `tombstone_thought` fails with a foreign key error**
Solution: Another table references the thought with `ON DELETE RESTRICT` or `NO ACTION`. The whole call rolled back, so no tombstone was written and the thought is still there. Remove or re-point the referencing rows first, then call it again.

**Issue: `thought_tombstones is append-only`**
Solution: Tombstone rows cannot be edited or removed, by design. Use `clear_tombstone(fingerprint, reason)` to lift a barrier. The row stays as history.

**Issue: `permission denied for function tombstone_thought`**
Solution: The functions are granted to `service_role` only. Call them with the service role key from server-side code, never from a browser with the anon key.
