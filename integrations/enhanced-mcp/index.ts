import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";

import {
  embedText,
  extractMetadata,
  detectSensitivity,
  resolveSensitivityTier,
  computeContentFingerprint,
  prepareThoughtPayload,
  applyEvergreenTag,
  normalizeStringArray,
  safeEmbedding,
  tableExists,
  escapeLikePattern,
  asString,
  asNumber,
  asInteger,
  asBoolean,
  asOptionalInteger,
  asUuid,
  UUID_PATTERN,
  isRecord,
} from "./_shared/helpers.ts";
import {
  entityLeaves,
  previewLine,
  quoteFenceOn,
  rowFence,
  stripEchoedFence,
  withheldNote,
  type RowFence,
} from "./_shared/fence.ts";
import { orderByCorrections } from "./_shared/ordering.ts";
import {
  resolvePhraseNow,
  resolveWhen,
  inWindow,
  windowFilter,
} from "./_shared/time-window.ts";

// ── Environment ───────────────────────────────────────────────────────────

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MCP_ACCESS_KEY = Deno.env.get("MCP_ACCESS_KEY")!;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ── Types ─────────────────────────────────────────────────────────────────

type ThoughtRow = {
  id: string;
  content: string;
  content_fingerprint?: string | null;
  type: string;
  sensitivity_tier: string;
  importance: number;
  quality_score: number;
  source_type: string;
  metadata: Record<string, unknown>;
  created_at: string;
  similarity?: number;
  rank?: number;
};

// schemas/enhanced-thoughts returns { id, fingerprint, matched_via }; older
// copies returned { thought_id, action, content_fingerprint }. Accept both.
type UpsertThoughtResult = {
  thought_id?: string;
  id?: string;
  action?: string;
  matched_via?: string | null;
  content_fingerprint?: string;
  fingerprint?: string;
};

// ── Helpers ───────────────────────────────────────────────────────────────

function toolSuccess(text: string, payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
  };
}

function toolFailure(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

function truncateContent(content: string, maxLen: number): string {
  if (!content || content.length <= maxLen) return content;
  return content.slice(0, maxLen) + "...";
}

type SourceInfo = {
  source_type: unknown;
  sensitivity_tier: unknown;
  metadata: unknown;
};

/**
 * True when a row is restricted by its column or by a
 * `metadata.sensitivity_tier` copy (the same rule search_thoughts_text
 * applies server-side).
 */
function isRestricted(tier: unknown, metadata: unknown): boolean {
  if (tier === "restricted") return true;
  return isRecord(metadata) && metadata.sensitivity_tier === "restricted";
}

/**
 * PostgREST filter that drops rows whose `metadata.sensitivity_tier` copy is
 * restricted; used beside `.neq("sensitivity_tier", "restricted")`.
 */
const METADATA_NOT_RESTRICTED =
  "metadata->>sensitivity_tier.is.null,metadata->>sensitivity_tier.neq.restricted";

const LOOKUP_BATCH = 100;

/**
 * For RPCs that return neither `source_type` nor `sensitivity_tier`
 * (match_thoughts, get_thought_connections): read them by id, so the
 * restricted filter and the quote fence decide from the columns. Returns
 * null when a lookup fails, and the caller refuses the whole read rather
 * than return rows it could not check. A row the lookup does not find is
 * treated as unknown: dropped by the restricted filter.
 */
async function lookupSources(
  ids: unknown[],
): Promise<Map<string, SourceInfo> | null> {
  const map = new Map<string, SourceInfo>();
  const wanted = ids.filter((id): id is string => typeof id === "string");
  for (let at = 0; at < wanted.length; at += LOOKUP_BATCH) {
    const { data, error } = await supabase
      .from("thoughts")
      .select("id, source_type, sensitivity_tier, metadata")
      .in("id", wanted.slice(at, at + LOOKUP_BATCH));
    if (error) {
      console.error("thought source/sensitivity lookup failed", error);
      return null;
    }
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      map.set(String(row.id), {
        source_type: row.source_type,
        sensitivity_tier: row.sensitivity_tier,
        metadata: row.metadata,
      });
    }
  }
  return map;
}

/** Keeps only rows the lookup found and that are not restricted. */
function dropRestricted<T extends Record<string, unknown>>(
  rows: T[],
  sources: Map<string, SourceInfo>,
): T[] {
  return rows.filter((row) => {
    const found = sources.get(String(row.id));
    return !!found && !isRestricted(found.sensitivity_tier, found.metadata);
  });
}

/**
 * Applies the quote fence to rows that carry `content` (and `metadata`):
 * returns the fenced copies (withheld rows dropped), one text line per kept
 * row built from the 500-character preview (cut first, then fenced), and how
 * many rows were withheld.
 */
function fenceContentRows<T extends Record<string, unknown>>(
  rows: T[],
  sourceOf: (row: T) => { sourceType: unknown; metadata: unknown },
  prefixOf: (row: T, index: number) => string,
  previewMax: number,
): { rows: T[]; lines: string[]; withheld: number } {
  const kept: T[] = [];
  const lines: string[] = [];
  let withheld = 0;
  for (const row of rows) {
    const source = sourceOf(row);
    const fence: RowFence | null = rowFence({
      id: row.id,
      sourceType: source.sourceType,
      metadata: source.metadata,
    });
    if (!fence) {
      withheld += 1;
      continue;
    }
    const content = asString(row.content, "");
    const prefix = prefixOf(row, kept.length);
    kept.push({
      ...row,
      content: fence.text(content),
      ...("metadata" in row ? { metadata: fence.leaves(row.metadata) } : {}),
    });
    lines.push(
      previewLine(prefix, fence.text(truncateContent(content, previewMax)), fence.fenced),
    );
  }
  return { rows: kept, lines, withheld };
}

/**
 * The refusal for restricted content: names the kinds the secret detector
 * found, never the matched text.
 */
function restrictedRefusal(subject: string, kinds: string[]): string {
  const found = kinds.length > 0 ? kinds.join(", ") : "restricted content";
  return (
    `${subject} looks like it holds a secret or identifier (${found}). ` +
    "Restricted content is local-only and cannot be stored through cloud MCP. " +
    "Remove the value (or replace it with a password-manager reference) and try again."
  );
}

function withNote(text: string, withheld: number): string {
  const note = withheldNote(withheld);
  return note ? `${text}\n${note}` : text;
}

// ── MCP Server ────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "open-brain-enhanced",
  version: "1.0.0",
});

// ── Fused search, time windows and correction ordering helpers ────────────

/** How long a missing search_thoughts_hybrid is remembered before asking again. */
const HYBRID_MISSING_TTL_MS = 5 * 60_000;
let hybridMissingUntil = 0;

/** PostgREST answers PGRST202 for a function it does not know; Postgres 42883. */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    /could not find the function|function .* does not exist/i.test(
      error.message ?? "",
    )
  );
}

/** The hybrid RPC name; one place, so a test copy can point elsewhere. */
const HYBRID_RPC = "search_thoughts_hybrid";

/**
 * Entity ids per thought when `schemas/entity-extraction` is installed
 * (`thought_entities`), else undefined: correction ordering then asks for
 * one more shared query term instead of a shared entity.
 */
async function entityIdsFor(
  ids: string[],
): Promise<Map<string, string[]> | undefined> {
  if (ids.length === 0) return undefined;
  if (!(await tableExists(supabase, "thought_entities"))) return undefined;
  const map = new Map<string, string[]>();
  for (let at = 0; at < ids.length; at += LOOKUP_BATCH) {
    const { data, error } = await supabase
      .from("thought_entities")
      .select("thought_id, entity_id")
      .in("thought_id", ids.slice(at, at + LOOKUP_BATCH));
    if (error) {
      console.error("thought_entities lookup failed; ordering without entities", error);
      return undefined;
    }
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const key = String(row.thought_id);
      const list = map.get(key) ?? [];
      list.push(String(row.entity_id));
      map.set(key, list);
    }
  }
  return map;
}

/** ` [corrected by #<id>]` for a corrected row, else "". */
function correctedLabel(row: Record<string, unknown>): string {
  return typeof row.corrected_by === "string"
    ? ` [corrected by #${row.corrected_by}]`
    : "";
}

/** Text answer and structured result for an ordered, fenced result list. */
function searchResult(
  rows: Record<string, unknown>[],
  sourceOf: (row: Record<string, unknown>) => { sourceType: unknown; metadata: unknown },
  prefixOf: (row: Record<string, unknown>, index: number) => string,
  extra: Record<string, unknown>,
  header: string[],
) {
  const fenced = fenceContentRows(rows, sourceOf, prefixOf, 500);
  const lines = [...header, ...fenced.lines];
  return toolSuccess(withNote(lines.join("\n"), fenced.withheld), {
    results: fenced.rows,
    ...(fenced.withheld > 0 && { withheld: fenced.withheld }),
    ...extra,
  });
}

// ── 1. brain_search_thoughts ────────────────────────────────────────────

server.registerTool(
  "brain_search_thoughts",
  {
    title: "Search Thoughts (Enhanced)",
    description:
      "Search over your stored thoughts. Semantic mode uses fused (vector + full-text) search when the hybrid-search schema is installed, and plain vector search otherwise; text mode is full-text only. Optional `when` takes a time phrase such as \"last week\". A newer thought that corrects an older one is listed first and the older one is labelled. Namespaced with brain_ prefix to avoid collision with the stock search_thoughts tool when both MCP servers are connected.",
    inputSchema: z.object({
      query: z.string().min(2).describe("Search query"),
      mode: z
        .enum(["semantic", "text"])
        .default("semantic")
        .optional()
        .describe("Search mode: semantic (fused or vector) or text (full-text search)"),
      limit: z.number().int().min(1).max(50).default(8).optional(),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .optional()
        .describe("Pagination offset (text mode only)"),
      min_similarity: z
        .number()
        .min(0)
        .max(1)
        .default(0.3)
        .optional()
        .describe("Minimum similarity threshold (semantic mode only)"),
      when: z
        .string()
        .optional()
        .describe(
          "Time phrase for created_at, e.g. \"last week\", \"yesterday\", \"in September\", \"since 2026-03-01\". Needs the BRAIN_TIMEZONE setting. Do not combine with start_date/end_date.",
        ),
      start_date: z
        .string()
        .optional()
        .describe("ISO 8601 start date filter on created_at"),
      end_date: z
        .string()
        .optional()
        .describe("ISO 8601 end date filter on created_at"),
      metadata_filter: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const query = asString(raw.query, "").trim();
      const mode = asString(raw.mode, "semantic");
      const limit = asInteger(raw.limit, 8, 1, 50);
      const offset = asInteger(raw.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const minSimilarity = asNumber(raw.min_similarity, 0.3, 0, 1);
      const startDate = raw.start_date
        ? asString(raw.start_date, "").trim()
        : null;
      const endDate = raw.end_date
        ? asString(raw.end_date, "").trim()
        : null;
      const metadataFilter = isRecord(raw.metadata_filter)
        ? raw.metadata_filter
        : {};

      if (query.length < 2) {
        return toolFailure("query must be at least 2 characters");
      }

      const resolved = resolveWhen(raw.when, !!(startDate || endDate));
      if (!resolved.ok) return toolFailure(resolved.message);
      const window = resolved.value;
      const windowHeader = window ? [`When: ${window.description}`] : [];
      const windowPayload = window ? { when: window.range } : {};

      if (mode === "text") {
        const filter: Record<string, unknown> = {
          ...(metadataFilter as Record<string, unknown>),
        };
        filter.exclude_restricted = true;
        if (startDate) filter.start_date = startDate;
        if (endDate) filter.end_date = endDate;
        if (window) Object.assign(filter, windowFilter(window));

        const { data, error } = await supabase.rpc("search_thoughts_text", {
          p_query: query,
          p_limit: limit,
          p_filter: filter,
          p_offset: offset,
        });

        if (error) {
          throw new Error(`search_thoughts_text failed: ${error.message}`);
        }

        const rows = ((data ?? []) as unknown as Record<string, unknown>[])
          .filter((row) => inWindow(row.created_at, window));
        const totalCount =
          rows.length > 0 ? Number(rows[0].total_count ?? rows.length) : 0;

        if (rows.length === 0) {
          return toolSuccess([...windowHeader, "No matches found."].join("\n"), {
            results: [],
            ...windowPayload,
            pagination: {
              total: 0,
              offset,
              limit,
              has_more: false,
            },
          });
        }

        // Correction ordering within this page (text mode pages in SQL).
        const sourceOf = (row: Record<string, unknown>) => ({
          sourceType: row.source_type,
          metadata: row.metadata,
        });
        const ordered = orderByCorrections(
          rows,
          query,
          rows.length,
          sourceOf,
          await entityIdsFor(rows.map((row) => String(row.id))),
        );

        return searchResult(
          ordered.rows,
          sourceOf,
          (row, index) =>
            `${offset + index + 1}. [${Number(row.rank ?? 0).toFixed(3)}] (${row.type}) #${row.id}${correctedLabel(row)}`,
          {
            search: "text",
            ...windowPayload,
            pagination: {
              total: totalCount,
              offset,
              limit,
              has_more: offset + rows.length < totalCount,
            },
          },
          windowHeader,
        );
      }

      // Semantic search (default). Candidates are over-fetched so the date,
      // restricted and correction steps have headroom; correction ordering
      // runs over every candidate, then the first `limit` are returned.
      const dateFilterActive = !!(startDate || endDate || window);

      // The embedding: a failure (or no key) still lets fused search run
      // its text arm, so the search does not fail outright.
      let queryEmbedding: number[] | null = null;
      let embeddingError: string | null = null;
      try {
        queryEmbedding = await embedText(query);
      } catch (error) {
        embeddingError = String(error);
      }

      // ── Fused search (schemas/hybrid-search), when installed ──
      if (Date.now() >= hybridMissingUntil) {
        const fetchCount = Math.min(Math.max(limit * 3, limit + 20), 100);
        const filters: Record<string, unknown> = {
          ...(metadataFilter as Record<string, unknown>),
          min_similarity: minSimilarity,
        };
        if (startDate) filters.start_date = startDate;
        if (endDate) filters.end_date = endDate;
        if (window) Object.assign(filters, windowFilter(window));

        const { data, error } = await supabase.rpc(HYBRID_RPC, {
          query_text: query,
          query_embedding: queryEmbedding,
          match_count: fetchCount,
          filters,
        });

        if (error && isMissingFunction(error)) {
          // Not installed: remember for a while and use the vector path.
          hybridMissingUntil = Date.now() + HYBRID_MISSING_TTL_MS;
        } else if (error) {
          // Installed but failing: surface it. Falling back would hide a
          // broken install behind different (vector-only) results.
          throw new Error(`${HYBRID_RPC} failed: ${error.message}`);
        } else {
          hybridMissingUntil = 0;
          // The RPC returns source_type and sensitivity_tier, and already
          // drops restricted rows; the check is kept here as well.
          const rows = ((data ?? []) as unknown as Record<string, unknown>[])
            .filter((row) => !isRestricted(row.sensitivity_tier, row.metadata))
            .filter((row) => inWindow(row.created_at, window));
          const textOnly = queryEmbedding === null;
          const header = [
            ...windowHeader,
            ...(textOnly
              ? [
                "(Embedding unavailable; fused search ran its full-text arm only.)",
              ]
              : []),
          ];
          const extra = {
            search: "hybrid",
            ...(textOnly && { text_only: true }),
            ...windowPayload,
          };
          if (rows.length === 0) {
            return toolSuccess([...header, "No matches found."].join("\n"), {
              results: [],
              ...extra,
            });
          }
          const sourceOf = (row: Record<string, unknown>) => ({
            sourceType: row.source_type,
            metadata: row.metadata,
          });
          const ordered = orderByCorrections(
            rows,
            query,
            limit,
            sourceOf,
            await entityIdsFor(rows.map((row) => String(row.id))),
          );
          const rank = (value: unknown) => (value == null ? "-" : String(value));
          return searchResult(
            ordered.rows,
            sourceOf,
            (row, index) =>
              `${index + 1}. [fused ${Number(row.fused_score ?? 0).toFixed(4)} | vector #${rank(row.vector_rank)} | text #${rank(row.text_rank)}] (${row.type ?? "unknown"}) #${row.id}${correctedLabel(row)}`,
            extra,
            header,
          );
        }
      }

      // ── Vector fallback (match_thoughts) ──
      if (queryEmbedding === null) {
        throw new Error(
          `embedding failed and fused search is not installed: ${embeddingError}`,
        );
      }
      // match_thoughts treats `filter` as a metadata containment test
      // (`metadata @> filter`) in every OB1 schema, so only the caller's
      // metadata filter goes in. The restricted and date filters run below,
      // on the looked-up columns.
      const semanticFilter: Record<string, unknown> = {
        ...(metadataFilter as Record<string, unknown>),
      };

      // Over-fetch when a date filter is active so the client-side filter
      // has headroom.
      const fetchCount = dateFilterActive
        ? Math.min(Math.max(limit * 3, 50), 500)
        : Math.min(limit + 20, 200);

      const { data, error } = await supabase.rpc("match_thoughts", {
        query_embedding: queryEmbedding,
        match_count: fetchCount,
        match_threshold: minSimilarity,
        filter: semanticFilter,
      });

      if (error) {
        throw new Error(`match_thoughts failed: ${error.message}`);
      }

      const datedRows = ((data ?? []) as ThoughtRow[])
        .filter((row) => !startDate || row.created_at >= startDate)
        .filter((row) => !endDate || row.created_at <= endDate)
        .filter((row) => inWindow(row.created_at, window));

      // match_thoughts returns neither sensitivity_tier nor source_type:
      // read both by id, drop restricted rows (column or metadata copy),
      // and refuse the read if the lookup fails.
      const sources = await lookupSources(datedRows.map((row) => row.id));
      if (!sources) {
        throw new Error(
          "could not check sensitivity for the semantic results; nothing returned",
        );
      }
      const kept = dropRestricted(
        datedRows as unknown as Record<string, unknown>[],
        sources,
      );
      const extra = { search: "semantic", ...windowPayload };

      if (kept.length === 0) {
        return toolSuccess([...windowHeader, "No matches found."].join("\n"), {
          results: [],
          ...extra,
        });
      }

      const sourceOf = (row: Record<string, unknown>) => {
        const found = sources.get(String(row.id));
        return {
          sourceType: found?.source_type,
          metadata: found ? found.metadata : row.metadata,
        };
      };
      const ordered = orderByCorrections(
        kept,
        query,
        limit,
        sourceOf,
        await entityIdsFor(kept.map((row) => String(row.id))),
      );

      return searchResult(
        ordered.rows,
        sourceOf,
        (row, index) => {
          const metadata = isRecord(row.metadata) ? row.metadata : {};
          const type = asString(metadata.type, asString(row.type, "unknown"));
          return `${index + 1}. [${Number(row.similarity ?? 0).toFixed(3)}] (${type}) #${row.id}${correctedLabel(row)}`;
        },
        extra,
        windowHeader,
      );
    } catch (error) {
      console.error("brain_search_thoughts failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 2. brain_list_thoughts ──────────────────────────────────────────────

server.registerTool(
  "brain_list_thoughts",
  {
    title: "List Thoughts (Enhanced)",
    description:
      "Enhanced listing of thoughts with filters, sorting, and pagination. Namespaced with brain_ prefix to avoid collision with the stock list_thoughts tool when both MCP servers are connected.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(20).optional(),
      offset: z.number().int().min(0).default(0).optional(),
      type: z
        .string()
        .optional()
        .describe(
          "Filter by thought type (e.g. idea, decision, lesson, task)",
        ),
      source_type: z
        .string()
        .optional()
        .describe("Filter by source type (e.g. chatgpt_import, mcp)"),
      when: z
        .string()
        .optional()
        .describe(
          "Time phrase for created_at, e.g. \"last week\" or \"in September\". Needs the BRAIN_TIMEZONE setting. Do not combine with start_date/end_date.",
        ),
      start_date: z
        .string()
        .optional()
        .describe("ISO 8601 start date filter on created_at"),
      end_date: z
        .string()
        .optional()
        .describe("ISO 8601 end date filter on created_at"),
      sort: z
        .enum(["created_at", "importance"])
        .default("created_at")
        .optional(),
      order: z.enum(["asc", "desc"]).default("desc").optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const limit = asInteger(raw.limit, 20, 1, 100);
      const offset = asInteger(raw.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const type = raw.type ? asString(raw.type, "").trim() : null;
      const sourceType = raw.source_type
        ? asString(raw.source_type, "").trim()
        : null;
      const startDate = raw.start_date
        ? asString(raw.start_date, "").trim()
        : null;
      const endDate = raw.end_date
        ? asString(raw.end_date, "").trim()
        : null;
      const resolved = resolveWhen(raw.when, !!(startDate || endDate));
      if (!resolved.ok) return toolFailure(resolved.message);
      const window = resolved.value;
      const sort = asString(raw.sort, "created_at");
      const order = asString(raw.order, "desc");

      // Count query (parallel with data query)
      let countQuery = supabase
        .from("thoughts")
        .select("id", { count: "exact", head: true })
        .neq("sensitivity_tier", "restricted")
        .or(METADATA_NOT_RESTRICTED);
      if (type) countQuery = countQuery.eq("type", type);
      if (sourceType) countQuery = countQuery.eq("source_type", sourceType);
      if (startDate) countQuery = countQuery.gte("created_at", startDate);
      if (endDate) countQuery = countQuery.lte("created_at", endDate);
      if (window?.startInstant) {
        countQuery = countQuery.gte("created_at", window.startInstant);
      }
      if (window?.endInstant) {
        countQuery = countQuery.lt("created_at", window.endInstant);
      }

      // Data query
      let dataQuery = supabase
        .from("thoughts")
        .select(
          "id, content, type, source_type, importance, quality_score, sensitivity_tier, metadata, created_at, updated_at",
        )
        .neq("sensitivity_tier", "restricted")
        .or(METADATA_NOT_RESTRICTED)
        .order(sort, { ascending: order === "asc" })
        .range(offset, offset + limit - 1);

      if (type) dataQuery = dataQuery.eq("type", type);
      if (sourceType) dataQuery = dataQuery.eq("source_type", sourceType);
      if (startDate) dataQuery = dataQuery.gte("created_at", startDate);
      if (endDate) dataQuery = dataQuery.lte("created_at", endDate);
      if (window?.startInstant) {
        dataQuery = dataQuery.gte("created_at", window.startInstant);
      }
      if (window?.endInstant) {
        dataQuery = dataQuery.lt("created_at", window.endInstant);
      }

      const [countRes, dataRes] = await Promise.all([countQuery, dataQuery]);

      if (dataRes.error) {
        throw new Error(
          `brain_list_thoughts query failed: ${dataRes.error.message}`,
        );
      }

      const rows = (dataRes.data ?? []) as ThoughtRow[];
      const total = countRes.count ?? 0;
      const hasMore = offset + rows.length < total;

      const fenced = fenceContentRows(
        rows as unknown as Record<string, unknown>[],
        (row) => ({ sourceType: row.source_type, metadata: row.metadata }),
        (row, i) => `${offset + i + 1}. (${row.type}) #${row.id}`,
        500,
      );
      const text = withNote(
        [
          ...(window ? [`When: ${window.description}`] : []),
          rows.length === 0
            ? "No thoughts found matching filters."
            : fenced.lines.join("\n"),
        ].join("\n"),
        fenced.withheld,
      );

      return toolSuccess(text, {
        results: fenced.rows,
        ...(window && { when: window.range }),
        ...(fenced.withheld > 0 && { withheld: fenced.withheld }),
        pagination: { total, offset, limit, has_more: hasMore },
      });
    } catch (error) {
      console.error("brain_list_thoughts failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 3. get_thought ──────────────────────────────────────────────────────

server.registerTool(
  "get_thought",
  {
    title: "Get Thought",
    description:
      "Fetch a thought by ID with its full metadata and provenance.",
    inputSchema: z.object({
      id: z
        .string()
        .regex(UUID_PATTERN, "id must be a UUID")
        .describe("Thought ID (UUID)"),
    }),
  },
  async (params) => {
    try {
      const id = asUuid((params as Record<string, unknown>).id);

      if (!id) {
        return toolFailure("id is required and must be a UUID");
      }

      const { data, error } = await supabase
        .from("thoughts")
        .select(
          "id, content, content_fingerprint, type, sensitivity_tier, importance, quality_score, source_type, metadata, created_at, updated_at",
        )
        .eq("id", id)
        .single();

      if (error || !data) {
        return toolFailure(`Thought #${id} not found`);
      }

      const row = data as ThoughtRow;

      if (isRestricted(row.sensitivity_tier, row.metadata)) {
        return toolFailure("This thought is restricted.");
      }

      const fence = rowFence({
        id: row.id,
        sourceType: row.source_type,
        metadata: row.metadata,
      });
      if (!fence) {
        return toolFailure(
          `Thought #${id} withheld: no usable id to mark its quoted text.`,
        );
      }
      const content = fence.text(asString(row.content, ""));
      const metadata = fence.leaves(row.metadata);

      const lines = [
        `(${row.type}) #${row.id}`,
        content,
        `Importance: ${row.importance} | Quality: ${row.quality_score} | Sensitivity: ${row.sensitivity_tier}`,
        `Source: ${row.source_type || "unknown"} | Created: ${row.created_at}`,
      ];

      // Show provenance from metadata if available
      const sources = metadata?.sources_seen;
      const agents = metadata?.agents_seen;
      if (Array.isArray(sources) && sources.length > 0) {
        lines.push(`Sources seen: ${sources.join(", ")}`);
      }
      if (Array.isArray(agents) && agents.length > 0) {
        lines.push(`Agents seen: ${agents.join(", ")}`);
      }

      return toolSuccess(lines.join("\n"), {
        thought: { ...row, content, metadata },
      });
    } catch (error) {
      console.error("get_thought failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 4. update_thought ───────────────────────────────────────────────────

server.registerTool(
  "update_thought",
  {
    title: "Update Thought",
    description:
      "Update the content of an existing thought. Re-generates embedding and metadata.",
    inputSchema: z.object({
      id: z
        .string()
        .regex(UUID_PATTERN, "id must be a UUID")
        .describe("Thought ID (UUID) to update"),
      content: z
        .string()
        .min(1)
        .describe("New content for the thought"),
    }),
  },
  async (params) => {
    try {
      const id = asUuid((params as Record<string, unknown>).id);
      // Strip a quote fence echoed back from a read before anything else
      // reads the content, so the stored text is the original.
      const content = stripEchoedFence(
        asString((params as Record<string, unknown>).content, ""),
      ).trim();

      if (!id) {
        return toolFailure("id is required and must be a UUID");
      }
      if (!content) {
        return toolFailure("content is required");
      }

      const { data: existing, error: fetchError } = await supabase
        .from("thoughts")
        .select("id, content, type, sensitivity_tier, importance, metadata")
        .eq("id", id)
        .single();

      if (fetchError || !existing) {
        return toolFailure(`Thought #${id} not found`);
      }

      if (isRestricted(existing.sensitivity_tier, existing.metadata)) {
        return toolFailure("Cannot update restricted thought");
      }

      const oldType =
        existing.type ??
        asString(
          (existing.metadata as Record<string, unknown>)?.type,
          "unknown",
        );

      // Detect sensitivity on the NEW content first so we can reject
      // restricted updates before paying for embedding + classification.
      const sensitivity = detectSensitivity(content);
      if (sensitivity.tier === "restricted") {
        return toolFailure(restrictedRefusal("Updated content", sensitivity.reasons));
      }

      const [embedding, extracted] = await Promise.all([
        embedText(content),
        extractMetadata(content),
      ]);

      const oldMetadata = isRecord(existing.metadata)
        ? existing.metadata
        : {};
      const fingerprint = await computeContentFingerprint(content);

      // Escalation-only tier resolution — never downgrade the stored tier.
      // If an existing `personal` thought is edited to remove the sensitive
      // phrasing, the row stays `personal` rather than silently becoming
      // `standard` and leaking into broad list/search responses. This
      // matches the invariant enforced in brain_capture_thought's pipeline
      // via resolveSensitivityTier (existing tier acts as the floor).
      const resolvedTier = resolveSensitivityTier(
        sensitivity.tier,
        existing.sensitivity_tier ?? undefined,
      );

      const metadata = {
        ...oldMetadata,
        type: extracted.type,
        summary: extracted.summary,
        topics: extracted.topics,
        tags: extracted.tags,
        people: extracted.people,
        action_items: extracted.action_items,
        confidence: extracted.confidence,
        sensitivity_reasons: sensitivity.reasons,
      };

      const finalizedMetadata = applyEvergreenTag(content, metadata);

      const { error: updateError } = await supabase
        .from("thoughts")
        .update({
          content,
          content_fingerprint: fingerprint,
          embedding,
          type: extracted.type,
          sensitivity_tier: resolvedTier,
          importance: existing.importance ?? 3,
          metadata: finalizedMetadata,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);

      if (updateError) {
        throw new Error(`update_thought failed: ${updateError.message}`);
      }

      const newType = asString(
        (finalizedMetadata as Record<string, unknown>).type,
        "unknown",
      );
      return toolSuccess(
        `Updated thought #${id}. Type: ${oldType} \u2192 ${newType}.`,
        { id, old_type: oldType, new_type: newType },
      );
    } catch (error) {
      console.error("update_thought failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 5. brain_capture_thought ────────────────────────────────────────────
//
// NOTE: `delete_thought` is intentionally not shipped in this initial PR.
// Hard `DELETE FROM thoughts WHERE id = ?` is irreversible and the
// companion schema (`schemas/enhanced-thoughts`) has no `deleted_at`
// tombstone column, so there is no safe soft-delete path today.
//
// The upstream maintainer's guidance on PR #127 was "depreciate and
// version rather than delete" — we will honour that in a follow-up
// once `deleted_at` + a `restore_thought` flow lands in the schema.
// See the README "Intentionally excluded" section for user-facing text.


server.registerTool(
  "brain_capture_thought",
  {
    title: "Capture Thought (Enhanced)",
    description:
      "Capture a new thought with automatic dedup by content fingerprint. Runs full enrichment pipeline including sensitivity detection, LLM-powered classification, and structured-capture parsing. Namespaced with brain_ prefix to avoid collision with the stock capture_thought tool when both MCP servers are connected.",
    inputSchema: z.object({
      content: z.string().min(1),
      source: z.string().default("mcp").optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      // Strip a quote fence echoed back from a read before anything else
      // reads the content, so the stored text is the original.
      const content = stripEchoedFence(asString(raw.content, "")).trim();
      const source = asString(raw.source, "mcp").trim() || "mcp";
      const extraMetadata = isRecord(raw.metadata) ? raw.metadata : {};

      if (!content) {
        return toolFailure("content is required");
      }

      // Pre-flight sensitivity check — restricted content blocked from cloud
      const sensitivity = detectSensitivity(content);
      if (sensitivity.tier === "restricted") {
        return toolFailure(restrictedRefusal("Content", sensitivity.reasons));
      }

      // Fingerprint-first dedup: if the exact content was already captured,
      // short-circuit BEFORE paying for LLM classification + embedding.
      // The upsert_thought RPC also dedups, but it runs after we've already
      // spent a full enrichment cycle — this saves the cost entirely.
      const preFingerprint = await computeContentFingerprint(content);
      if (preFingerprint) {
        const { data: existing, error: existingError } = await supabase
          .from("thoughts")
          .select(
            "id, type, sensitivity_tier, importance, quality_score, source_type, metadata, content_fingerprint",
          )
          .eq("content_fingerprint", preFingerprint)
          .maybeSingle();

        if (!existingError && existing) {
          // The duplicate may be another source's thought: fence its
          // metadata like any read (a withheld row returns no metadata).
          // A restricted duplicate returns no metadata at all.
          const fence = isRestricted(existing.sensitivity_tier, existing.metadata)
            ? null
            : rowFence({
              id: existing.id,
              sourceType: existing.source_type,
              metadata: existing.metadata,
            });
          return toolSuccess(
            `Duplicate of thought #${existing.id} (${existing.type}). No new capture.`,
            {
              thought_id: existing.id,
              action: "deduplicated",
              content_fingerprint: existing.content_fingerprint,
              type: existing.type,
              sensitivity_tier: existing.sensitivity_tier,
              metadata: fence ? fence.leaves(existing.metadata) : null,
            },
          );
        }
      }

      // Use canonical pipeline with live LLM classification
      const prepared = await prepareThoughtPayload(content, {
        source,
        source_type: asString(extraMetadata.source_type, source),
        metadata: extraMetadata,
      });

      const { data, error } = await supabase.rpc("upsert_thought", {
        p_content: prepared.content,
        p_payload: {
          type: prepared.type,
          sensitivity_tier: prepared.sensitivity_tier,
          importance: prepared.importance,
          quality_score: prepared.quality_score,
          source_type: prepared.source_type,
          metadata: prepared.metadata,
          created_at: new Date().toISOString(),
          ...(safeEmbedding(prepared.embedding) && {
            embedding: prepared.embedding,
          }),
        },
      });

      if (error) {
        throw new Error(`upsert_thought failed: ${error.message}`);
      }

      const result = data as UpsertThoughtResult | null;
      const thoughtId = result?.thought_id ?? result?.id;
      if (!result || !thoughtId) {
        throw new Error("upsert_thought returned no result");
      }
      // `action` from older copies; otherwise matched_via is "inserted"
      // (or absent) for a new row and names the match for a merge.
      const action = result.action ??
        (!result.matched_via || result.matched_via === "inserted"
          ? "inserted"
          : "updated");

      return toolSuccess(
        `${action === "inserted" ? "Captured new" : "Updated"} thought #${thoughtId} as ${prepared.type}.`,
        {
          thought_id: thoughtId,
          action,
          content_fingerprint: result.content_fingerprint ?? result.fingerprint,
          type: prepared.type,
          sensitivity_tier: prepared.sensitivity_tier,
          metadata: prepared.metadata,
        },
      );
    } catch (error) {
      console.error("brain_capture_thought failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 6. brain_thought_stats ──────────────────────────────────────────────

server.registerTool(
  "brain_thought_stats",
  {
    title: "Thought Statistics (Enhanced)",
    description:
      "Summaries of thought type/topic activity. Uses server-side aggregation for accurate counts across entire brain. Namespaced with brain_ prefix to avoid collision with the stock thought_stats tool when both MCP servers are connected.",
    inputSchema: z.object({
      since_days: z
        .number()
        .int()
        .min(0)
        .max(3650)
        .default(0)
        .optional(),
    }),
  },
  async (params) => {
    try {
      const sinceDays = asInteger(
        (params as Record<string, unknown>).since_days,
        0,
        0,
        3650,
      );

      const { data, error } = await supabase.rpc("brain_stats_aggregate", {
        p_since_days: sinceDays,
      });

      if (error) {
        throw new Error(`brain_stats query failed: ${error.message}`);
      }

      const aggregate = (data ?? {}) as Record<string, unknown>;
      const total =
        typeof aggregate.total === "number" ? aggregate.total : 0;
      const topTypes = Array.isArray(aggregate.top_types)
        ? (aggregate.top_types as Array<{ type: string; count: number }>)
        : [];
      const topTopics = Array.isArray(aggregate.top_topics)
        ? (aggregate.top_topics as Array<{ topic: string; count: number }>)
        : [];

      const windowLabel =
        sinceDays === 0 ? "all time" : `last ${sinceDays} day(s)`;
      const summary = [
        `Window: ${windowLabel}`,
        `Total thoughts: ${total}`,
        `Top types: ${topTypes.map((t) => `${t.type}=${t.count}`).join(", ") || "none"}`,
        `Top topics: ${topTopics.map((t) => `${t.topic}=${t.count}`).join(", ") || "none"}`,
      ].join("\n");

      return toolSuccess(summary, {
        total,
        top_types: topTypes,
        top_topics: topTopics,
      });
    } catch (error) {
      console.error("brain_thought_stats failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 7. search_thoughts_text ─────────────────────────────────────────────

server.registerTool(
  "search_thoughts_text",
  {
    title: "Full-Text Search",
    description:
      "Direct full-text search over thoughts. Simpler than search_thoughts for text-only queries.",
    inputSchema: z.object({
      query: z.string().min(2).describe("Search query"),
      limit: z.number().int().min(1).max(50).default(8).optional(),
      offset: z.number().int().min(0).default(0).optional(),
      when: z
        .string()
        .optional()
        .describe(
          "Time phrase for created_at, e.g. \"last week\" or \"yesterday\". Needs the BRAIN_TIMEZONE setting.",
        ),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const query = asString(raw.query, "").trim();
      const limit = asInteger(raw.limit, 8, 1, 50);
      const offset = asInteger(raw.offset, 0, 0, Number.MAX_SAFE_INTEGER);

      if (query.length < 2) {
        return toolFailure("query must be at least 2 characters");
      }

      const resolved = resolveWhen(raw.when, false);
      if (!resolved.ok) return toolFailure(resolved.message);
      const window = resolved.value;

      const { data, error } = await supabase.rpc("search_thoughts_text", {
        p_query: query,
        p_limit: limit,
        p_filter: {
          exclude_restricted: true,
          ...(window ? windowFilter(window) : {}),
        },
        p_offset: offset,
      });

      if (error) {
        throw new Error(`search_thoughts_text failed: ${error.message}`);
      }

      const rows = ((data ?? []) as ThoughtRow[])
        .filter((row) => inWindow(row.created_at, window));
      const header = window ? [`When: ${window.description}`] : [];

      if (rows.length === 0) {
        return toolSuccess([...header, "No matches found."].join("\n"), {
          results: [],
          ...(window && { when: window.range }),
        });
      }

      const fenced = fenceContentRows(
        rows as unknown as Record<string, unknown>[],
        (row) => ({ sourceType: row.source_type, metadata: row.metadata }),
        (row, index) =>
          `${offset + index + 1}. [${Number(row.rank ?? 0).toFixed(3)}] (${row.type}) #${row.id}`,
        500,
      );

      return toolSuccess(
        withNote([...header, ...fenced.lines].join("\n"), fenced.withheld),
        {
          results: fenced.rows,
          ...(fenced.withheld > 0 && { withheld: fenced.withheld }),
          ...(window && { when: window.range }),
        },
      );
    } catch (error) {
      console.error("search_thoughts_text failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 8. count_thoughts ───────────────────────────────────────────────────

server.registerTool(
  "count_thoughts",
  {
    title: "Count Thoughts",
    description:
      "Count thoughts matching optional filters. Fast metadata query without returning content.",
    inputSchema: z.object({
      type: z.string().optional().describe("Filter by thought type"),
      source_type: z
        .string()
        .optional()
        .describe("Filter by source type"),
      start_date: z
        .string()
        .optional()
        .describe("ISO 8601 start date filter on created_at"),
      end_date: z
        .string()
        .optional()
        .describe("ISO 8601 end date filter on created_at"),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const type = raw.type ? asString(raw.type, "").trim() : null;
      const sourceType = raw.source_type
        ? asString(raw.source_type, "").trim()
        : null;
      const startDate = raw.start_date
        ? asString(raw.start_date, "").trim()
        : null;
      const endDate = raw.end_date
        ? asString(raw.end_date, "").trim()
        : null;

      let query = supabase
        .from("thoughts")
        .select("id", { count: "exact", head: true })
        .neq("sensitivity_tier", "restricted");
      if (type) query = query.eq("type", type);
      if (sourceType) query = query.eq("source_type", sourceType);
      if (startDate) query = query.gte("created_at", startDate);
      if (endDate) query = query.lte("created_at", endDate);

      const { count, error } = await query;
      if (error) {
        throw new Error(`count_thoughts query failed: ${error.message}`);
      }

      const filters: Record<string, string> = {};
      if (type) filters.type = type;
      if (sourceType) filters.source_type = sourceType;
      if (startDate) filters.start_date = startDate;
      if (endDate) filters.end_date = endDate;

      const filterDesc =
        Object.keys(filters).length > 0
          ? ` (filters: ${Object.entries(filters).map(([k, v]) => `${k}=${v}`).join(", ")})`
          : "";

      return toolSuccess(`Count: ${count ?? 0}${filterDesc}`, {
        count: count ?? 0,
        filters,
      });
    } catch (error) {
      console.error("count_thoughts failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 9. related_thoughts ─────────────────────────────────────────────────

server.registerTool(
  "related_thoughts",
  {
    title: "Related Thoughts",
    description:
      "Find thoughts related to a given thought via the knowledge graph connections.",
    inputSchema: z.object({
      thought_id: z
        .string()
        .regex(UUID_PATTERN, "thought_id must be a UUID")
        .describe("Thought ID (UUID) to find connections for"),
      limit: z.number().int().min(1).max(20).default(10).optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const thoughtId = asUuid(raw.thought_id);
      const limit = asInteger(raw.limit, 10, 1, 20);

      if (!thoughtId) {
        return toolFailure("thought_id is required and must be a UUID");
      }

      const { data, error } = await supabase.rpc(
        "get_thought_connections",
        {
          p_thought_id: thoughtId,
          p_limit: limit,
        },
      );

      if (error) {
        // Graceful degradation if the RPC doesn't exist
        if (
          error.message.includes("function") &&
          error.message.includes("does not exist")
        ) {
          return toolSuccess(
            "The get_thought_connections RPC is not available. " +
              "Install schemas/knowledge-graph to enable related thought discovery.",
            { available: false },
          );
        }
        throw new Error(
          `get_thought_connections failed: ${error.message}`,
        );
      }

      const rows = (data ?? []) as Record<string, unknown>[];

      if (rows.length === 0) {
        return toolSuccess(
          `No related thoughts found for #${thoughtId}.`,
          { results: [], thought_id: thoughtId },
        );
      }

      // get_thought_connections returns neither source_type nor metadata:
      // read them by id. The RPC drops rows whose column is restricted;
      // the lookup also drops a restricted metadata copy, and a failed
      // lookup refuses the read. preview, content and the shared
      // topic/people strings are this row's text, so they share its fence.
      const sources = await lookupSources(rows.map((row) => row.id));
      if (!sources) {
        throw new Error(
          "could not check sensitivity for the related thoughts; nothing returned",
        );
      }
      const kept: Record<string, unknown>[] = [];
      const lines: string[] = [];
      let withheld = 0;
      for (const row of dropRestricted(rows, sources)) {
        const found = sources.get(String(row.id));
        const fence = rowFence({
          id: row.id,
          sourceType: found?.source_type,
          metadata: found?.metadata,
        });
        if (!fence) {
          withheld += 1;
          continue;
        }
        const out: Record<string, unknown> = { ...row };
        for (const key of ["preview", "content"]) {
          if (typeof row[key] === "string") out[key] = fence.text(row[key] as string);
        }
        for (const key of ["shared_topics", "shared_people"]) {
          if (key in row) out[key] = fence.leaves(row[key]);
        }
        lines.push(
          previewLine(
            `${kept.length + 1}. #${row.id} (${row.type})`,
            fence.text(truncateContent(asString(row.preview ?? row.content, ""), 300)),
            fence.fenced,
          ),
        );
        kept.push(out);
      }

      return toolSuccess(
        withNote(
          `Found ${kept.length} related thought(s) for #${thoughtId}:\n${lines.join("\n")}`,
          withheld,
        ),
        {
          results: kept,
          thought_id: thoughtId,
          ...(withheld > 0 && { withheld }),
        },
      );
    } catch (error) {
      console.error("related_thoughts failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── resolve_time_phrase ─────────────────────────────────────────────────

server.registerTool(
  "resolve_time_phrase",
  {
    title: "Resolve Time Phrase",
    description:
      "Resolve a time phrase such as \"last week\", \"yesterday\" or \"since March 3\" to the exact date range the search tools' `when` argument would use, in the BRAIN_TIMEZONE zone. Reads nothing from the brain.",
    inputSchema: z.object({
      phrase: z.string().min(1).describe("The time phrase to resolve"),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  (params) => {
    try {
      const phrase = asString((params as Record<string, unknown>).phrase, "").trim();
      const resolved = resolvePhraseNow(phrase);
      if (!resolved.ok) return toolFailure(resolved.message);
      const range = resolved.value;
      return toolSuccess(
        [
          range.description,
          `Start (inclusive): ${range.startInstant ?? "open"}`,
          `End (exclusive): ${range.endInstant ?? "open"}`,
        ].join("\n"),
        { phrase, range },
      );
    } catch (error) {
      console.error("resolve_time_phrase failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 10. ops_capture_status (schema-backed: needs Smart Ingest Pipeline) ─

server.registerTool(
  "ops_capture_status",
  {
    title: "Ops Capture Status",
    description:
      "Operational health checks for ingestion jobs. Requires the Smart Ingest Pipeline schema.",
    inputSchema: z.object({
      sample_limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(20)
        .optional(),
      include_samples: z.boolean().default(true).optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const sampleLimit = asInteger(raw.sample_limit, 20, 1, 100);
      const includeSamples = asBoolean(raw.include_samples, true);

      // Schema guard: check if ingestion_jobs table exists
      const hasTable = await tableExists(supabase, "ingestion_jobs");
      if (!hasTable) {
        return toolSuccess(
          "This tool requires the Smart Ingest Pipeline schema. " +
            "Install schemas/smart-ingest to enable operational monitoring of ingestion jobs.",
          { available: false },
        );
      }

      // Parallel queries: recent jobs + count by status
      const [recentRes, totalCountRes, completedCountRes, errorCountRes] =
        await Promise.all([
          supabase
            .from("ingestion_jobs")
            .select(
              "id, source_label, status, extracted_count, added_count, skipped_count, created_at, completed_at",
            )
            .order("created_at", { ascending: false })
            .limit(sampleLimit),
          supabase
            .from("ingestion_jobs")
            .select("id", { count: "exact", head: true }),
          supabase
            .from("ingestion_jobs")
            .select("id", { count: "exact", head: true })
            .eq("status", "complete"),
          supabase
            .from("ingestion_jobs")
            .select("id", { count: "exact", head: true })
            .eq("status", "error"),
        ]);

      if (recentRes.error) {
        throw new Error(
          `ingestion_jobs query failed: ${recentRes.error.message}`,
        );
      }

      const jobs = (recentRes.data ?? []) as Record<string, unknown>[];
      const totalJobs = totalCountRes.count ?? 0;
      const completedJobs = completedCountRes.count ?? 0;
      const errorJobs = errorCountRes.count ?? 0;

      const statusSummary = [
        `Ingestion Job Status`,
        `Total jobs: ${totalJobs}`,
        `Completed: ${completedJobs}`,
        `Errors: ${errorJobs}`,
        `Recent samples: ${jobs.length}`,
      ];

      const payload: Record<string, unknown> = {
        available: true,
        total_jobs: totalJobs,
        completed_jobs: completedJobs,
        error_jobs: errorJobs,
      };

      if (includeSamples) {
        payload.recent_jobs = jobs;
      }

      return toolSuccess(statusSummary.join("\n"), payload);
    } catch (error) {
      console.error("ops_capture_status failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 11. graph_search (schema-backed: needs Knowledge Graph) ─────────────

server.registerTool(
  "graph_search",
  {
    title: "Graph Search",
    description:
      "Search entities by name or type. Returns entities from the knowledge graph with their thought counts.",
    inputSchema: z.object({
      query: z
        .string()
        .min(1)
        .describe("Search term for entity name"),
      entity_type: z
        .string()
        .optional()
        .describe(
          "Filter: person, project, topic, tool, organization, place",
        ),
      limit: z.number().int().min(1).max(50).default(20).optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const query = asString(raw.query, "").trim();
      const entityType = raw.entity_type
        ? asString(raw.entity_type, "").trim()
        : null;
      const limit = asInteger(raw.limit, 20, 1, 50);

      if (!query) {
        return toolFailure("query is required");
      }

      // Schema guard: check if entities table exists
      const hasTable = await tableExists(supabase, "entities");
      if (!hasTable) {
        return toolSuccess(
          "This tool requires the Knowledge Graph schema. " +
            "Install schemas/knowledge-graph to enable entity search and graph exploration.",
          { available: false },
        );
      }

      // Escape LIKE wildcards in the user query — unescaped `%` or `_` turns
      // a search for "100%" into the ILIKE pattern `%100%%`, matching every
      // entity whose name contains "100" instead of the literal substring.
      const safeQuery = escapeLikePattern(query);
      let q = supabase
        .from("entities")
        .select(
          "id, entity_type, canonical_name, aliases, metadata, first_seen_at, last_seen_at",
        )
        .ilike("canonical_name", `%${safeQuery}%`)
        .order("last_seen_at", { ascending: false })
        .limit(limit);

      if (entityType) {
        q = q.eq("entity_type", entityType);
      }

      const { data: entities, error } = await q;
      if (error) {
        throw new Error(`graph_search failed: ${error.message}`);
      }

      if (!entities || entities.length === 0) {
        return toolSuccess("No entities found.", {
          results: [],
          total: 0,
        });
      }

      // Get thought counts for each entity, excluding restricted thoughts
      const entityIds = entities.map(
        (e: Record<string, unknown>) => e.id as number,
      );
      const { data: countRows, error: countError } = await supabase
        .from("thought_entities")
        .select("entity_id, thoughts!inner(sensitivity_tier)")
        .in("entity_id", entityIds)
        .neq("thoughts.sensitivity_tier", "restricted");

      if (countError) {
        console.error("thought count query failed", countError);
      }

      const countMap = new Map<number, number>();
      if (countRows) {
        for (const row of countRows) {
          const eid = (row as Record<string, unknown>).entity_id as number;
          countMap.set(eid, (countMap.get(eid) ?? 0) + 1);
        }
      }

      // Entity names, aliases and metadata are extracted from thoughts of
      // any source, so they come back fenced under entity:<id>.
      const results = entities.map((e: Record<string, unknown>) => ({
        ...entityLeaves(e, e.id),
        thought_count: countMap.get(e.id as number) ?? 0,
      }));

      const fenceOn = quoteFenceOn();
      const lines = results.map((e: Record<string, unknown>) =>
        fenceOn
          ? `#${e.id} [${e.entity_type}] (${e.thought_count} thoughts, last seen ${e.last_seen_at})\n${e.canonical_name}`
          : `#${e.id} [${e.entity_type}] ${e.canonical_name} (${e.thought_count} thoughts, last seen ${e.last_seen_at})`,
      );

      return toolSuccess(
        `Found ${results.length} entities:\n${lines.join("\n")}`,
        { results, total: results.length },
      );
    } catch (error) {
      console.error("graph_search failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 12. entity_detail (schema-backed: needs Knowledge Graph) ────────────

server.registerTool(
  "entity_detail",
  {
    title: "Entity Detail",
    description:
      "Get full entity info with connected thoughts and edges from the knowledge graph.",
    inputSchema: z.object({
      entity_id: z.number().int().min(1).describe("Entity ID"),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const entityId = asInteger(
        raw.entity_id,
        0,
        1,
        Number.MAX_SAFE_INTEGER,
      );

      if (!entityId) {
        return toolFailure("entity_id is required");
      }

      // Schema guard
      const hasTable = await tableExists(supabase, "entities");
      if (!hasTable) {
        return toolSuccess(
          "This tool requires the Knowledge Graph schema. " +
            "Install schemas/knowledge-graph to enable entity detail views.",
          { available: false },
        );
      }

      // Fetch entity
      const { data: entity, error: entityError } = await supabase
        .from("entities")
        .select("*")
        .eq("id", entityId)
        .maybeSingle();

      if (entityError) {
        throw new Error(`entity fetch failed: ${entityError.message}`);
      }
      if (!entity) {
        return toolFailure(`Entity #${entityId} not found`);
      }

      // Fetch linked thoughts (excluding restricted), limit 20 most recent
      const { data: thoughtLinks, error: tlError } = await supabase
        .from("thought_entities")
        .select("thought_id, mention_role, confidence")
        .eq("entity_id", entityId)
        .limit(100);

      if (tlError) {
        throw new Error(
          `thought_entities fetch failed: ${tlError.message}`,
        );
      }

      let thoughts: Record<string, unknown>[] = [];
      let withheld = 0;
      if (thoughtLinks && thoughtLinks.length > 0) {
        const thoughtIds = (
          thoughtLinks as Record<string, unknown>[]
        ).map((tl) => tl.thought_id as string);
        const { data: thoughtRows, error: tError } = await supabase
          .from("thoughts")
          .select(
            "id, content, type, source_type, metadata, created_at, sensitivity_tier",
          )
          .in("id", thoughtIds)
          .neq("sensitivity_tier", "restricted")
          .or(METADATA_NOT_RESTRICTED)
          .order("created_at", { ascending: false })
          .limit(20);

        if (tError) {
          console.error("thoughts fetch failed", tError);
        } else if (thoughtRows) {
          const roleMap = new Map<string, string>();
          for (const tl of thoughtLinks as Record<string, unknown>[]) {
            roleMap.set(
              tl.thought_id as string,
              tl.mention_role as string,
            );
          }
          for (const t of thoughtRows as Record<string, unknown>[]) {
            const fence = rowFence({
              id: t.id,
              sourceType: t.source_type,
              metadata: t.metadata,
            });
            if (!fence) {
              withheld += 1;
              continue;
            }
            thoughts.push({
              id: t.id,
              // Cut first, then fence, so the cut never breaks the fence.
              content: fence.text(truncateContent(asString(t.content, ""), 300)),
              type: t.type,
              created_at: t.created_at,
              mention_role:
                roleMap.get(t.id as string) ?? "mentioned",
            });
          }
        }
      }

      // Fetch edges (both directions)
      const { data: edgesFrom, error: efError } = await supabase
        .from("edges")
        .select("id, to_entity_id, relation, support_count, confidence")
        .eq("from_entity_id", entityId);

      const { data: edgesTo, error: etError } = await supabase
        .from("edges")
        .select(
          "id, from_entity_id, relation, support_count, confidence",
        )
        .eq("to_entity_id", entityId);

      if (efError) console.error("edges from fetch failed", efError);
      if (etError) console.error("edges to fetch failed", etError);

      // Collect all connected entity IDs to resolve names
      const connectedIds = new Set<number>();
      for (const e of (edgesFrom ?? []) as Record<string, unknown>[]) {
        connectedIds.add(e.to_entity_id as number);
      }
      for (const e of (edgesTo ?? []) as Record<string, unknown>[]) {
        connectedIds.add(e.from_entity_id as number);
      }

      const nameMap = new Map<number, { name: string; type: string }>();
      if (connectedIds.size > 0) {
        const { data: connEntities } = await supabase
          .from("entities")
          .select("id, canonical_name, entity_type")
          .in("id", Array.from(connectedIds));
        if (connEntities) {
          for (const ce of connEntities as Record<string, unknown>[]) {
            nameMap.set(ce.id as number, {
              // Another entity's name: fenced under that entity's id.
              name: entityLeaves(ce.canonical_name as string, ce.id),
              type: ce.entity_type as string,
            });
          }
        }
      }

      const edges = [
        ...((edgesFrom ?? []) as Record<string, unknown>[]).map((e) => ({
          edge_id: e.id,
          direction: "outgoing",
          relation: e.relation,
          other_entity_id: e.to_entity_id,
          other_entity_name:
            nameMap.get(e.to_entity_id as number)?.name ?? "unknown",
          other_entity_type:
            nameMap.get(e.to_entity_id as number)?.type ?? "unknown",
          support_count: e.support_count,
          confidence: e.confidence,
        })),
        ...((edgesTo ?? []) as Record<string, unknown>[]).map((e) => ({
          edge_id: e.id,
          direction: "incoming",
          relation: e.relation,
          other_entity_id: e.from_entity_id,
          other_entity_name:
            nameMap.get(e.from_entity_id as number)?.name ?? "unknown",
          other_entity_type:
            nameMap.get(e.from_entity_id as number)?.type ?? "unknown",
          support_count: e.support_count,
          confidence: e.confidence,
        })),
      ];

      // The entity's own names and metadata: fenced under entity:<id>.
      const rawEntity = entity as Record<string, unknown>;
      const entityData = entityLeaves(rawEntity, rawEntity.id);
      const fenceOn = quoteFenceOn();
      const summary = [
        fenceOn
          ? `Entity #${entityData.id} [${entityData.entity_type}]:\n${entityData.canonical_name}`
          : `Entity #${entityData.id}: ${entityData.canonical_name} [${entityData.entity_type}]`,
        `Aliases: ${JSON.stringify(entityData.aliases)}`,
        `First seen: ${entityData.first_seen_at}, Last seen: ${entityData.last_seen_at}`,
        `Connected thoughts: ${thoughts.length}`,
        ...(withheld > 0 ? [withheldNote(withheld)] : []),
        `Edges: ${edges.length}`,
      ];

      if (edges.length > 0) {
        summary.push("Connections:");
        for (const edge of edges) {
          summary.push(
            `  ${edge.direction === "outgoing" ? "\u2192" : "\u2190"} ${edge.relation} \u2192 ${edge.other_entity_name} [${edge.other_entity_type}] (support: ${edge.support_count})`,
          );
        }
      }

      return toolSuccess(summary.join("\n"), {
        entity: entityData,
        thoughts,
        edges,
        ...(withheld > 0 && { withheld }),
      });
    } catch (error) {
      console.error("entity_detail failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── 13. ops_source_monitor (schema-backed: needs ops views) ────────────

server.registerTool(
  "ops_source_monitor",
  {
    title: "Ops Source Monitor",
    description:
      "Per-source ingestion counts, errors, and recent failures. Requires operational monitoring views.",
    inputSchema: z.object({
      sample_limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(25)
        .optional(),
    }),
  },
  async (params) => {
    try {
      const raw = params as Record<string, unknown>;
      const sampleLimit = asInteger(raw.sample_limit, 25, 1, 100);

      // Schema guard: check that one of the views this tool actually reads
      // exists. The previous guard checked `ops_source_volume_24h`, a view
      // name that exists in neither this repo nor the brain-health-monitoring
      // recipe — so once the recipe WAS installed, this tool still returned
      // "install required views". Use the real view name.
      const hasView = await tableExists(
        supabase,
        "ops_source_ingestion_24h",
      );
      if (!hasView) {
        return toolSuccess(
          "This tool requires operational monitoring views. " +
            "Install the brain-health-monitoring recipe to enable per-source monitoring.",
          { available: false },
        );
      }

      const [
        sourceIngestionResponse,
        sourceErrorsResponse,
        sourceFailuresResponse,
      ] = await Promise.all([
        supabase
          .from("ops_source_ingestion_24h")
          .select("source, status, events_24h")
          .order("source", { ascending: true })
          .limit(250),
        supabase
          .from("ops_source_errors_24h")
          .select("source, error_events_24h")
          .order("source", { ascending: true })
          .limit(100),
        supabase
          .from("ops_source_recent_failures")
          .select(
            "id, source, status, reason, source_event_id, metadata, created_at",
          )
          .order("created_at", { ascending: false })
          .limit(sampleLimit),
      ]);

      // If one of the individual views is missing (partial install), fall
      // back to a graceful "not fully installed" response rather than
      // raising — the tool should light up in best-effort mode.
      const viewMissing = (err: { message?: string } | null | undefined) =>
        !!err?.message &&
        /(does not exist|not found|relation .* does not exist)/i.test(err.message);

      if (
        viewMissing(sourceIngestionResponse.error) ||
        viewMissing(sourceErrorsResponse.error) ||
        viewMissing(sourceFailuresResponse.error)
      ) {
        return toolSuccess(
          "Ops monitoring views are only partially installed. " +
            "Verify the brain-health-monitoring recipe has been applied in full.",
          {
            available: false,
            ingestion_ok: !viewMissing(sourceIngestionResponse.error),
            errors_ok: !viewMissing(sourceErrorsResponse.error),
            failures_ok: !viewMissing(sourceFailuresResponse.error),
          },
        );
      }

      if (sourceIngestionResponse.error) {
        throw new Error(
          `ops_source_ingestion_24h query failed: ${sourceIngestionResponse.error.message}`,
        );
      }
      if (sourceErrorsResponse.error) {
        throw new Error(
          `ops_source_errors_24h query failed: ${sourceErrorsResponse.error.message}`,
        );
      }
      if (sourceFailuresResponse.error) {
        throw new Error(
          `ops_source_recent_failures query failed: ${sourceFailuresResponse.error.message}`,
        );
      }

      type SourceIngestionRow = {
        source: string;
        status: string;
        events_24h: number;
      };
      type SourceErrorRow = {
        source: string;
        error_events_24h: number;
      };

      const sourceIngestionRows = (sourceIngestionResponse.data ??
        []) as SourceIngestionRow[];
      const sourceErrorRows = (sourceErrorsResponse.data ??
        []) as SourceErrorRow[];
      const sourceFailureRows = (sourceFailuresResponse.data ??
        []) as Record<string, unknown>[];

      const statusBySource = new Map<string, string>();
      for (const row of sourceIngestionRows) {
        if (!statusBySource.has(row.source)) {
          statusBySource.set(row.source, "PASS");
        }
      }
      for (const row of sourceErrorRows) {
        if (Number(row.error_events_24h) > 0) {
          statusBySource.set(row.source, "ATTN");
        }
      }

      const sourceStatuses = [...statusBySource.entries()]
        .map(([source, status]) => ({ source, status }))
        .sort((a, b) => a.source.localeCompare(b.source));

      const summaryLines = [
        "Per-Source Monitor (24h)",
        ...sourceStatuses.map((row) => `${row.source}: ${row.status}`),
        `Recent failure samples: ${sourceFailureRows.length}`,
      ];

      return toolSuccess(summaryLines.join("\n"), {
        available: true,
        source_statuses: sourceStatuses,
        source_ingestion_24h: sourceIngestionRows,
        source_errors_24h: sourceErrorRows,
        source_recent_failures: sourceFailureRows,
      });
    } catch (error) {
      console.error("ops_source_monitor failed", error);
      return toolFailure(String(error));
    }
  },
);

// ── Hono App with Auth + CORS ─────────────────────────────────────────────

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};

const app = new Hono();

/**
 * Constant-time compare for the MCP access key. Uses
 * `crypto.subtle.timingSafeEqual` where available (Deno >= 1.41), falling
 * back to a manual XOR loop on older runtimes. Both paths short-circuit
 * on length mismatch — for fixed-length 32-char keys this is acceptable;
 * a variable-length key deployment should prefer the SubtleCrypto path
 * which operates on equal-length Uint8Array buffers.
 */
function timingSafeEqualStrings(a: string, b: string): boolean {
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
  // Fallback: manual XOR loop — constant-time across equal-length inputs.
  let diff = 0;
  for (let i = 0; i < aBuf.length; i++) diff |= aBuf[i] ^ bBuf[i];
  return diff === 0;
}

// CORS preflight -- required for browser/Electron-based clients (Claude Desktop, claude.ai)
app.options("*", (c) => {
  return c.text("ok", 200, corsHeaders);
});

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

  // Header-only auth: `x-brain-key: <key>` or `Authorization: Bearer <key>`.
  // We do NOT accept the key via a `?key=` query parameter — URL query
  // strings end up in Supabase/CDN/proxy access logs, which leaks the
  // credential into places that don't get rotated with the secret itself.
  const headerKey = c.req.header("x-brain-key");
  const authHeader = c.req.header("authorization") ?? c.req.header("Authorization");
  const bearerKey = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  const provided = headerKey ?? bearerKey;
  if (!provided || !timingSafeEqualStrings(provided, MCP_ACCESS_KEY)) {
    return c.json(
      { error: "Invalid or missing access key" },
      401,
      corsHeaders,
    );
  }

  // Fix: Claude Desktop connectors don't send the Accept header that
  // StreamableHTTPTransport requires. Build a patched request if missing.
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
    Object.defineProperty(c.req, "raw", {
      value: patched,
      writable: true,
    });
  }

  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

Deno.serve(app.fetch);
