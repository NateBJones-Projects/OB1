/**
 * delete-thought-mcp — Standalone MCP Edge Function that adds a single tool:
 *   delete_thought(id)
 *
 * The core open-brain MCP server does not expose a delete path. This
 * integration adds one without modifying the core server — deploy alongside
 * your main MCP connector and register as a separate custom connector.
 *
 * Behavior:
 *   - Pre-flight fetch to confirm the thought exists (so the caller gets a
 *     clear "not found" instead of a silent success).
 *   - Hard delete — the row is gone once this returns. Recovery depends on
 *     your database backup strategy (see README).
 *
 * Auth: x-brain-key header OR ?key=... URL query parameter.
 *
 * Env vars:
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   MCP_ACCESS_KEY
 *   DELETE_TOMBSTONES   optional, default off. `on`, `true`, `1` or `yes`
 *                       deletes through the tombstone_thought RPC from
 *                       `schemas/thought-tombstones`; anything else (or
 *                       unset) keeps the plain hard delete above. When on and
 *                       the RPC is not installed, the tool refuses to delete
 *                       rather than fall back to a plain delete.
 *
 * Extension hook:
 *   If you install the thought_audit schema (see `schemas/thought-audit`)
 *   you can extend this function to write an audit row before the delete
 *   so the prior content is preserved for recovery. Left out of the base
 *   integration to keep dependencies minimal.
 */

import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MCP_ACCESS_KEY = Deno.env.get("MCP_ACCESS_KEY")!;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Tombstone mode is opt-in: only an explicit "on" value enables it. Unset,
// empty or unrecognised values keep the original hard-delete behaviour.
const TOMBSTONES_ON = ["on", "true", "1", "yes"].includes(
  (Deno.env.get("DELETE_TOMBSTONES") ?? "").trim().toLowerCase(),
);

// Fixed, content-free reason code accepted by tombstone_thought
// (pattern ^[a-z][a-z0-9._-]{0,63}$).
const TOMBSTONE_REASON = "user-request";

const DESCRIPTION_HARD_DELETE =
  "Permanently delete a thought by UUID. The row is hard-deleted — recovery depends on your database backups. Returns a confirmation including the prior content length so the caller can log what was removed.";

const DESCRIPTION_TOMBSTONE =
  "Permanently delete a thought by UUID and record a tombstone for its content. The row is removed (recovery depends on your database backups) and the same text is barred from being captured again until clear_tombstone is run, while the tombstone barrier trigger is enabled. Returns a confirmation including the prior content length and the tombstoned fingerprints.";

type RpcError = { code?: string; message?: string } | null;

function isMissingRpc(error: RpcError): boolean {
  if (!error) return false;
  return error.code === "PGRST202" ||
    /could not find the function/i.test(error.message ?? "");
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function tombstoneDelete(id: string, priorLength: number) {
  const { data, error } = await supabase.rpc("tombstone_thought", {
    p_thought_id: id,
    p_reason: TOMBSTONE_REASON,
  });

  if (isMissingRpc(error)) {
    return textResult(
      "delete_thought refused: DELETE_TOMBSTONES is on but the tombstone_thought function is not installed. " +
        "Install schemas/thought-tombstones, or turn DELETE_TOMBSTONES off to use the plain hard delete. Nothing was deleted.",
      true,
    );
  }

  if (error?.code === "P0002") {
    return textResult(`Thought not found: ${id}`, true);
  }

  if (error) {
    return textResult(`delete_thought error: ${error.message}`, true);
  }

  const result = (data ?? {}) as {
    status?: string;
    fingerprints?: string[];
    other_rows_with_fingerprint?: number;
  };
  const fingerprints = Array.isArray(result.fingerprints)
    ? result.fingerprints.join(", ")
    : "";

  if (result.status === "already_tombstoned") {
    return textResult(
      `Thought ${id} was already deleted and tombstoned by another request (fingerprints: ${fingerprints}).`,
    );
  }

  if (result.status !== "tombstoned") {
    return textResult(
      `delete_thought error: unexpected tombstone_thought result: ${JSON.stringify(data)}`,
      true,
    );
  }

  const others = result.other_rows_with_fingerprint ?? 0;
  const lines = [
    `Deleted thought ${id} (prior content length: ${priorLength} chars).`,
    `Its content is now barred from re-import until clear_tombstone is run (fingerprints: ${fingerprints}).`,
    "The bar holds only while the trg_thoughts_tombstone_barrier trigger on thoughts is enabled.",
  ];
  if (others > 0) {
    lines.push(
      `Note: ${others} other thought(s) still share a tombstoned fingerprint and were left in place.`,
    );
  }
  return textResult(lines.join("\n"));
}

// --- MCP Server Setup ---

const server = new McpServer({
  name: "open-brain-delete-thought",
  version: "1.0.0",
});

server.registerTool(
  "delete_thought",
  {
    title: "Delete Thought",
    description: TOMBSTONES_ON ? DESCRIPTION_TOMBSTONE : DESCRIPTION_HARD_DELETE,
    inputSchema: {
      id: z.string().uuid().describe("UUID of the thought to delete"),
    },
  },
  async ({ id }) => {
    try {
      // Pre-flight fetch so "not found" is a clear, distinct outcome.
      const { data: existing, error: fetchError } = await supabase
        .from("thoughts")
        .select("id, content")
        .eq("id", id)
        .single();

      if (fetchError || !existing) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Thought not found: ${id}`,
            },
          ],
          isError: true,
        };
      }

      if (TOMBSTONES_ON) {
        return await tombstoneDelete(
          id,
          typeof existing.content === "string" ? existing.content.length : 0,
        );
      }

      const { error } = await supabase.from("thoughts").delete().eq("id", id);

      if (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `delete_thought error: ${error.message}`,
            },
          ],
          isError: true,
        };
      }

      const priorLength =
        typeof existing.content === "string" ? existing.content.length : 0;

      return {
        content: [
          {
            type: "text" as const,
            text: `Deleted thought ${id} (prior content length: ${priorLength} chars).`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [
          { type: "text" as const, text: `Error: ${(err as Error).message}` },
        ],
        isError: true,
      };
    }
  },
);

// --- Hono app with auth + CORS ---

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};

/**
 * Constant-time compare for the MCP access key. Fails closed: an unset or
 * empty configured key never matches. Uses `crypto.subtle.timingSafeEqual`
 * where available (Deno), falling back to a manual XOR loop. Both paths
 * short-circuit on length mismatch, which is acceptable for fixed-length keys.
 */
function timingSafeEqualStrings(a: string, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  const enc = new TextEncoder();
  const aBuf = enc.encode(a);
  const bBuf = enc.encode(b);
  const subtle = (crypto as unknown as {
    subtle?: { timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean };
  }).subtle;
  if (typeof subtle?.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(aBuf, bBuf);
  }
  // Fallback: manual XOR loop, constant-time across equal-length inputs.
  let diff = 0;
  for (let i = 0; i < aBuf.length; i++) diff |= aBuf[i] ^ bBuf[i];
  return diff === 0;
}

const app = new Hono();

app.options("*", (c) => c.text("ok", 200, corsHeaders));

app.all("*", async (c) => {
  // Reject non-POST requests up front. This server is stateless over
  // streamable HTTP: there is no standalone SSE stream (GET) or session
  // termination (DELETE) to serve. Without this guard a GET falls through to
  // StreamableHTTPTransport.handleRequest, which parks it on an SSE stream
  // that never emits and never closes. mcp-remote always sends a GET probe
  // (OAuth discovery) before its initialize POST, so that probe hangs and
  // the MCP handshake times out at the client with no error server-side.
  if (c.req.method !== "POST") {
    return c.json({ error: "Method not allowed" }, 405, { ...corsHeaders, Allow: "POST, OPTIONS" });
  }

  const provided =
    c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || !timingSafeEqualStrings(provided, MCP_ACCESS_KEY)) {
    return c.json({ error: "Invalid or missing access key" }, 401, corsHeaders);
  }

  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-ignore -- duplex required for streaming body in Deno
      duplex: "half",
    });
    Object.defineProperty(c.req, "raw", { value: patched, writable: true });
  }

  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

Deno.serve(app.fetch);
