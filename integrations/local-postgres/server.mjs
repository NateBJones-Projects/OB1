import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { z } from "zod";
import pg from "pg";
import { LLMFactory } from "./llm-factory/index.mjs";

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const llm = LLMFactory.fromEnv();

const MCP_ACCESS_KEY = process.env.MCP_ACCESS_KEY;
const PORT = Number(process.env.PORT || 8787);
const CITATION_BASE_URL =
  process.env.OPEN_BRAIN_CITATION_BASE_URL || "https://openbrain.local/thoughts";

// pgvector halfvec literal: number[] -> '[0.1,0.2,...]'
const toVector = (arr) => `[${arr.join(",")}]`;

const thoughtTitle = (content, createdAt) => {
  const first = content.replace(/\s+/g, " ").trim().slice(0, 80);
  const prefix = createdAt ? new Date(createdAt).toLocaleDateString() : "Open Brain";
  return first ? `${prefix} - ${first}` : `${prefix} thought`;
};
const thoughtUrl = (id) => `${CITATION_BASE_URL.replace(/\/$/, "")}/${id}`;

// ── DB layer (replaces @supabase/supabase-js / PostgREST with direct SQL) ─────
const db = {
  async matchThoughts(embedding, threshold, count) {
    const { rows } = await pool.query(
      `SELECT * FROM match_thoughts($1::halfvec, $2, $3, $4::jsonb)`,
      [toVector(embedding), threshold, count, "{}"]
    );
    return rows;
  },
  async getThought(id) {
    const { rows } = await pool.query(
      `SELECT id, content, metadata, created_at, updated_at FROM thoughts WHERE id = $1`,
      [id]
    );
    return rows[0] || null;
  },
  async listThoughts({ limit, type, topic, person, days }) {
    const { rows } = await pool.query(
      `SELECT content, metadata, created_at FROM thoughts
       WHERE ($2::text IS NULL OR metadata @> jsonb_build_object('type', $2::text))
         AND ($3::text IS NULL OR metadata @> jsonb_build_object('topics', jsonb_build_array($3::text)))
         AND ($4::text IS NULL OR metadata @> jsonb_build_object('people', jsonb_build_array($4::text)))
         AND ($5::int  IS NULL OR created_at >= now() - ($5::int * interval '1 day'))
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit, type ?? null, topic ?? null, person ?? null, days ?? null]
    );
    return rows;
  },
  async stats() {
    const count = (await pool.query(`SELECT count(*)::int AS n FROM thoughts`)).rows[0].n;
    const rows = (
      await pool.query(`SELECT metadata, created_at FROM thoughts ORDER BY created_at DESC`)
    ).rows;
    return { count, rows };
  },
  async upsertThought(content, payload) {
    const { rows } = await pool.query(`SELECT upsert_thought($1, $2::jsonb) AS result`, [
      content,
      JSON.stringify(payload),
    ]);
    return rows[0].result; // { id, fingerprint }
  },
  async setEmbedding(id, embedding) {
    await pool.query(`UPDATE thoughts SET embedding = $1::halfvec WHERE id = $2`, [
      toVector(embedding),
      id,
    ]);
  },
};

// ── LLM (via the Node factory: Vertex proxy + direct Vertex + OpenRouter) ─────
const META_SYSTEM = `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there. Respond with JSON only, no prose.`;

async function getEmbedding(text) {
  return llm.embed(text);
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/\{[\s\S]*\}/); // strip stray prose / code fences
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}

async function extractMetadata(text) {
  try {
    const out = await llm.chat({ system: META_SYSTEM, prompt: text, jsonMode: true });
    return safeJson(out) || { topics: ["uncategorized"], type: "observation" };
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// ── MCP server (tool set + behavior identical to server/index.ts) ─────────────
function buildServer() {
  const server = new McpServer({ name: "open-brain", version: "1.0.0" });
  const ok = (text) => ({ content: [{ type: "text", text }] });
  const err = (text) => ({ content: [{ type: "text", text }], isError: true });

  server.registerTool(
    "search",
    {
      title: "Search Open Brain",
      description:
        "Search Open Brain memories by meaning. Read-only ChatGPT-compatibility tool.",
      annotations: { readOnlyHint: true },
      inputSchema: { query: z.string().describe("The search query") },
    },
    async ({ query }) => {
      try {
        const rows = await db.matchThoughts(await getEmbedding(query), 0.5, 10);
        const results = rows.map((t) => ({
          id: t.id,
          title: thoughtTitle(t.content, t.created_at),
          url: thoughtUrl(t.id),
        }));
        return ok(JSON.stringify({ results }));
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "fetch",
    {
      title: "Fetch Open Brain Thought",
      description: "Fetch one thought by ID after search. Read-only ChatGPT-compatibility tool.",
      annotations: { readOnlyHint: true },
      inputSchema: { id: z.string().describe("The thought ID from search") },
    },
    async ({ id }) => {
      try {
        const t = await db.getThought(id);
        if (!t) return err("Fetch error: not found");
        return ok(
          JSON.stringify({
            id: t.id,
            title: thoughtTitle(t.content, t.created_at),
            text: t.content,
            url: thoughtUrl(t.id),
            metadata: { ...t.metadata, created_at: t.created_at, updated_at: t.updated_at },
          })
        );
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "search_thoughts",
    {
      title: "Search Thoughts",
      description:
        "Search captured thoughts by meaning. Use when the user asks about a topic, person, or idea they've captured.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        query: z.string().describe("What to search for"),
        limit: z.number().optional().default(10),
        threshold: z.number().optional().default(0.5),
      },
    },
    async ({ query, limit, threshold }) => {
      try {
        const rows = await db.matchThoughts(await getEmbedding(query), threshold, limit);
        if (!rows.length) return ok(`No thoughts found matching "${query}".`);
        const out = rows.map((t, i) => {
          const m = t.metadata || {};
          const parts = [
            `--- Result ${i + 1} (${(t.similarity * 100).toFixed(1)}% match) ---`,
            `Captured: ${new Date(t.created_at).toLocaleDateString()}`,
            `Type: ${m.type || "unknown"}`,
          ];
          if (Array.isArray(m.topics) && m.topics.length) parts.push(`Topics: ${m.topics.join(", ")}`);
          if (Array.isArray(m.people) && m.people.length) parts.push(`People: ${m.people.join(", ")}`);
          if (Array.isArray(m.action_items) && m.action_items.length)
            parts.push(`Actions: ${m.action_items.join("; ")}`);
          parts.push(`\n${t.content}`);
          return parts.join("\n");
        });
        return ok(`Found ${rows.length} thought(s):\n\n${out.join("\n\n")}`);
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "list_thoughts",
    {
      title: "List Recent Thoughts",
      description: "List recent thoughts with optional filters by type, topic, person, or time range.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        limit: z.number().optional().default(10),
        type: z.string().optional().describe("observation, task, idea, reference, person_note"),
        topic: z.string().optional().describe("Filter by topic tag"),
        person: z.string().optional().describe("Filter by person mentioned"),
        days: z.number().optional().describe("Only thoughts from the last N days"),
      },
    },
    async ({ limit, type, topic, person, days }) => {
      try {
        const rows = await db.listThoughts({ limit, type, topic, person, days });
        if (!rows.length) return ok("No thoughts found.");
        const out = rows.map((t, i) => {
          const m = t.metadata || {};
          const tags = Array.isArray(m.topics) ? m.topics.join(", ") : "";
          return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] (${m.type || "??"}${
            tags ? " - " + tags : ""
          })\n   ${t.content}`;
        });
        return ok(`${rows.length} recent thought(s):\n\n${out.join("\n\n")}`);
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "thought_stats",
    {
      title: "Thought Statistics",
      description: "Summary of all captured thoughts: totals, types, top topics, and people.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      try {
        const { count, rows } = await db.stats();
        const types = {},
          topics = {},
          people = {};
        for (const r of rows) {
          const m = r.metadata || {};
          if (m.type) types[m.type] = (types[m.type] || 0) + 1;
          if (Array.isArray(m.topics)) for (const t of m.topics) topics[t] = (topics[t] || 0) + 1;
          if (Array.isArray(m.people)) for (const p of m.people) people[p] = (people[p] || 0) + 1;
        }
        const sort = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 10);
        const lines = [
          `Total thoughts: ${count}`,
          `Date range: ${
            rows.length
              ? new Date(rows[rows.length - 1].created_at).toLocaleDateString() +
                " → " +
                new Date(rows[0].created_at).toLocaleDateString()
              : "N/A"
          }`,
          "",
          "Types:",
          ...sort(types).map(([k, v]) => `  ${k}: ${v}`),
        ];
        if (Object.keys(topics).length) {
          lines.push("", "Top topics:");
          for (const [k, v] of sort(topics)) lines.push(`  ${k}: ${v}`);
        }
        if (Object.keys(people).length) {
          lines.push("", "People mentioned:");
          for (const [k, v] of sort(people)) lines.push(`  ${k}: ${v}`);
        }
        return ok(lines.join("\n"));
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "capture_thought",
    {
      title: "Capture Thought",
      description:
        "Save a new thought to the Open Brain. Generates an embedding and extracts metadata automatically.",
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      inputSchema: {
        content: z.string().describe("A clear, standalone statement to store"),
      },
    },
    async ({ content }) => {
      try {
        const [embedding, metadata] = await Promise.all([
          getEmbedding(content),
          extractMetadata(content),
        ]);
        const res = await db.upsertThought(content, { metadata: { ...metadata, source: "mcp" } });
        await db.setEmbedding(res.id, embedding);
        let msg = `Captured as ${metadata.type || "thought"}`;
        if (Array.isArray(metadata.topics) && metadata.topics.length)
          msg += ` — ${metadata.topics.join(", ")}`;
        if (Array.isArray(metadata.people) && metadata.people.length)
          msg += ` | People: ${metadata.people.join(", ")}`;
        if (Array.isArray(metadata.action_items) && metadata.action_items.length)
          msg += ` | Actions: ${metadata.action_items.join("; ")}`;
        return ok(msg);
      } catch (e) {
        return err(`Error: ${e.message}`);
      }
    }
  );

  return server;
}

// ── Hono app: auth + CORS + stateless per-request MCP (same as server/index.ts) ─
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id, mcp-protocol-version, last-event-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const app = new Hono();
app.options("*", (c) => c.text("ok", 200, corsHeaders));
app.all("*", async (c) => {
  // Reject non-POST up front (upstream fix, integrations/*/index.ts #426). This
  // server is stateless over streamable HTTP: no standalone SSE stream (GET) or
  // session termination (DELETE). Otherwise a GET reaches the transport and parks
  // on an SSE stream that never emits — mcp-remote's GET probe hangs and the
  // handshake times out client-side with no server error.
  if (c.req.method !== "POST") {
    return c.json({ error: "Method not allowed" }, 405, { ...corsHeaders, Allow: "POST, OPTIONS" });
  }
  const provided = c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || provided !== MCP_ACCESS_KEY) {
    // JSON-RPC error envelope (HTTP 200) so strict MCP hosts keep the connection alive.
    return c.json(
      { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null },
      200,
      corsHeaders
    );
  }
  // Some clients (Claude Desktop) omit the SSE Accept header the transport needs.
  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      duplex: "half",
    });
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
console.log("LLM factory:", JSON.stringify(llm.describe()));
