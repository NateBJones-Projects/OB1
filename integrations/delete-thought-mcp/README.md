# Delete Thought MCP

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@txcfi-scott](https://github.com/txcfi-scott)**

> Standalone MCP Edge Function that adds a `delete_thought` tool — hard-deletes a thought by UUID with a pre-flight fetch and a clear confirmation response.

## What It Does

The core Open Brain MCP server exposes capture/search/list/stats tools but has no delete path. As a result, thoughts accumulate forever — there is no way for an AI client to remove a test entry, a duplicate, or something captured in error without dropping into the Supabase SQL editor.

This integration deploys a second Edge Function that exposes exactly one tool, `delete_thought(id)`. It is a hard delete (the row is removed), with a pre-flight existence check so the caller sees a distinct "not found" outcome rather than a silent success.

**Recovery:** this is a hard delete, not a soft delete. Recovery depends on your Supabase project's database backups (daily backups are available on paid tiers; Point-in-Time Recovery on higher tiers). If you need recoverable deletes, install the companion `schemas/thought-audit` schema and extend this function to write an audit row with the prior content before the delete — see the "Audit hook" section below.

**Optional tombstones:** with the `DELETE_TOMBSTONES` setting turned on, a delete also records a tombstone so the deleted text cannot be silently re-imported. See [Tombstone mode (optional)](#tombstone-mode-optional).

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md))
- Supabase CLI installed
- Optional, for tombstone mode only: the [`schemas/thought-tombstones`](https://github.com/NateBJones-Projects/OB1/tree/main/schemas/thought-tombstones) schema installed

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
DELETE THOUGHT MCP -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR OPEN BRAIN SETUP
  Project URL:              ____________
  Service role key:         ____________
  MCP access key:           ____________

GENERATED DURING SETUP
  Delete Thought URL:       https://<project>.supabase.co/functions/v1/delete-thought-mcp
  Custom connector name:    Open Brain — Delete

--------------------------------------
```

## Steps

### 1. Create the Edge Function

From the root of your local Open Brain repo:

**1. Create the function folder:**

```bash
supabase functions new delete-thought-mcp
```

**2. Copy the integration code:**

```bash
curl -o supabase/functions/delete-thought-mcp/index.ts \
  https://raw.githubusercontent.com/NateBJones-Projects/OB1/main/integrations/delete-thought-mcp/index.ts
curl -o supabase/functions/delete-thought-mcp/deno.json \
  https://raw.githubusercontent.com/NateBJones-Projects/OB1/main/integrations/delete-thought-mcp/deno.json
```

### 2. Set environment variables

```bash
supabase secrets set MCP_ACCESS_KEY="your-mcp-access-key"
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by the Supabase platform.

Optional: to delete through tombstones, install [`schemas/thought-tombstones`](https://github.com/NateBJones-Projects/OB1/tree/main/schemas/thought-tombstones) first, then:

```bash
supabase secrets set DELETE_TOMBSTONES="on"
```

Leave it unset to keep the plain hard delete. See [Tombstone mode (optional)](#tombstone-mode-optional).

### 3. Deploy

```bash
supabase functions deploy delete-thought-mcp --no-verify-jwt
```

### 4. Register the connector

In Claude Desktop: **Settings → Connectors → Add custom connector**, paste:

```
https://<project>.supabase.co/functions/v1/delete-thought-mcp?key=<MCP_ACCESS_KEY>
```

Use a distinct connector name (e.g. `Open Brain — Delete`) so the tool is easy to spot in your tool list.

### 5. Verify

Ask Claude: `Call the delete_thought tool with id = "<some-uuid>".`

Run through this short verification sequence:

1. Capture a throwaway thought and copy its id from the response.
2. Call `delete_thought` with that id — you should see `Deleted thought <id> (prior content length: N chars).`
3. Call `delete_thought` with the same id again — you should see `Thought not found: <id>` with `isError: true`.
4. Confirm in the Supabase Table Editor that the row is gone (reload the Table Editor if it still appears cached).

## Expected Outcome

- A new Edge Function at `https://<project>.supabase.co/functions/v1/delete-thought-mcp`.
- A custom connector in your AI client that exposes exactly one tool, `delete_thought`.
- Invoking the tool with a valid UUID removes that row from the `thoughts` table and returns a confirmation.
- Invoking with a non-existent UUID returns a clear `Thought not found: <id>` error.

The [MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md) explains how to manage your tool surface area as you add this and other custom connectors.

## Tombstone mode (optional)

A plain delete leaves no trace, so the next import or sync that replays the same source can bring the deleted text straight back. Tombstone mode closes that gap.

| `DELETE_TOMBSTONES` | What `delete_thought` does |
| --- | --- |
| unset, or anything other than `on`, `true`, `1`, `yes` (default) | Exactly the original behaviour: pre-flight fetch, then a plain hard delete of the row. |
| `on`, `true`, `1` or `yes` | Pre-flight fetch, then `tombstone_thought(id, 'user-request')`, which records the content fingerprint in `thought_tombstones` and removes the row in one transaction. |

In tombstone mode the success message says the thought was deleted, lists the tombstoned fingerprints, and notes that its content is barred from re-import until `clear_tombstone` is run. The bar only holds while the `trg_thoughts_tombstone_barrier` trigger is enabled. It installs disabled; see the [thought-tombstones README](https://github.com/NateBJones-Projects/OB1/blob/main/schemas/thought-tombstones/README.md) to turn it on. Unknown ids still return `Thought not found: <id>`.

If the setting is on but `tombstone_thought` is not installed, the tool **refuses** and deletes nothing. You asked for tombstones, so it never quietly falls back to a plain delete. Install `schemas/thought-tombstones` or turn the setting off.

To bring back a tombstoned text on purpose, run `SELECT public.clear_tombstone('<fingerprint>', 'user-restore');` and capture it again as a new thought.

## Audit Hook (optional)

If you also install `schemas/thought-audit`, extend this function to write an audit row before the delete so the prior `content`, `metadata`, and `created_at` are preserved in `thought_audit` for recovery or historical audit queries. A minimal sketch:

```ts
// Before the delete call:
await supabase.from("thought_audit").insert({
  thought_id: id,
  action: "delete",
  diff: {
    previous_content: existing.content,
    previous_metadata: existing.metadata ?? null,
  },
  actor_context: { origin: "mcp:delete_thought" },
});
```

Left out of the base integration to keep its dependencies to a single table.

## Troubleshooting

**Issue: Tool call returns `401 Invalid or missing access key`**
Solution: Confirm the `?key=` in your custom connector URL matches the `MCP_ACCESS_KEY` secret set on the Edge Function. If you rotate the key, re-deploy and update the connector URL.

**Issue: `delete_thought error: permission denied for table thoughts`**
Solution: Ensure your service role has DELETE permission on `public.thoughts`. The getting-started guide grants this in Step 2.5 — re-run `grant select, insert, update, delete on table public.thoughts to service_role;` in the SQL editor if it was missed.

**Issue: Tool succeeds but the row is still visible in the Table Editor**
Solution: The Table Editor caches results. Reload the page, or run `select id from thoughts where id = '<uuid>'` directly in the SQL Editor to confirm the row is gone.

**Issue: `delete_thought refused: DELETE_TOMBSTONES is on but the tombstone_thought function is not installed`**
Solution: Run [`schemas/thought-tombstones/schema.sql`](https://github.com/NateBJones-Projects/OB1/blob/main/schemas/thought-tombstones/schema.sql) in the SQL Editor, or unset `DELETE_TOMBSTONES` to go back to the plain hard delete. If you just installed the schema, the API's schema cache may be stale: run `NOTIFY pgrst, 'reload schema';` and try again. Nothing is deleted while this message appears.

**Security note:** Access keys are compared in constant time (`crypto.subtle.timingSafeEqual`), and an unset or empty `MCP_ACCESS_KEY` rejects every request.

## Attribution

Adapted from a multi-participant capture design used across live Claude / ChatGPT / Codex sessions. Released as a standalone integration so any Open Brain user can opt in without modifying the core server.
