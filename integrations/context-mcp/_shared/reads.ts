/**
 * Database reads for the Context MCP server. Every read is a SELECT through PostgREST with the
 * service role; nothing here inserts, updates, deletes or calls a model.
 *
 * Optional columns. The `type`, `importance`, `sensitivity_tier` and `source_type` columns come
 * from `schemas/enhanced-thoughts`; `updated_at` from the base setup. Each is probed before a
 * tool runs. A column that does not exist (Postgres error 42703) is treated as absent and the
 * tool says what it is doing without it. Any other probe error stops the tool: when the server
 * cannot tell which columns exist, it cannot tell which rows are restricted, so it returns
 * nothing rather than guess.
 *
 * Restricted rows. A row is hidden when its `sensitivity_tier` column or its
 * `metadata.sensitivity_tier` is `restricted` (trimmed, any case). The filter runs twice: in the
 * query (exact value, NULL kept) and again on every returned row in code (trimmed, lower-cased),
 * including rows the hybrid-search function returns.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export const OPTIONAL_COLUMNS = [
  "type",
  "importance",
  "sensitivity_tier",
  "source_type",
  "updated_at",
] as const;
export type OptionalColumn = (typeof OPTIONAL_COLUMNS)[number];
export type Columns = Readonly<Record<OptionalColumn, boolean>>;

export interface ThoughtRow {
  id: string;
  content: string;
  created_at: string;
  updated_at?: string | null;
  type?: string | null;
  importance?: number | null;
  sensitivity_tier?: string | null;
  source_type?: string | null;
  metadata: Record<string, unknown> | null;
}

/** A light row for counts: no content, metadata reduced to the keys the counts need. */
export interface ScanRow {
  id: string;
  type?: string | null;
  source_type?: string | null;
  sensitivity_tier?: string | null;
  meta_tier?: string | null;
  meta_source_type?: string | null;
  meta_source?: string | null;
}

export class ColumnProbeError extends Error {}

const PROBE_TTL_MS = 60_000;
let probeCache: { at: number; columns: Columns } | null = null;

function missingColumn(error: { code?: string; message?: string }): boolean {
  return error.code === "42703" || /column .* does not exist/iu.test(error.message ?? "");
}

/** Which optional columns `public.thoughts` has. Cached for a minute per function instance. */
export async function probeColumns(db: SupabaseClient): Promise<Columns> {
  const now = Date.now();
  if (probeCache !== null && now - probeCache.at < PROBE_TTL_MS) return probeCache.columns;
  const results = await Promise.all(
    OPTIONAL_COLUMNS.map(async (column) => {
      const { error } = await db.from("thoughts").select(column).limit(1);
      if (!error) return [column, true] as const;
      if (missingColumn(error)) return [column, false] as const;
      throw new ColumnProbeError(
        `could not inspect thoughts.${column} (${error.message}); nothing returned`,
      );
    }),
  );
  const columns = Object.freeze(Object.fromEntries(results)) as Columns;
  probeCache = { at: now, columns };
  return columns;
}

/** One line per missing column, saying what the tools do without it. */
export function columnNotes(columns: Columns): string[] {
  const notes: string[] = [];
  if (!columns.sensitivity_tier) {
    notes.push(
      "No sensitivity_tier column: restricted rows are hidden by metadata.sensitivity_tier only.",
    );
  }
  if (!columns.type) notes.push("No type column: no breakdown by type, no decisions/tasks list.");
  if (!columns.importance) notes.push("No importance column: recent thoughts ranked by time only.");
  if (!columns.source_type) {
    notes.push("No source_type column: source read from metadata; rows without one are fenced.");
  }
  if (!columns.updated_at) notes.push("No updated_at column: updated thoughts cannot be listed.");
  return notes;
}

export function selectFull(columns: Columns): string {
  const parts = ["id", "content", "created_at", "metadata"];
  for (const column of OPTIONAL_COLUMNS) if (columns[column]) parts.push(column);
  return parts.join(", ");
}

export function selectScan(columns: Columns): string {
  const parts = [
    "id",
    "meta_tier:metadata->>sensitivity_tier",
    "meta_source_type:metadata->>source_type",
    "meta_source:metadata->>source",
  ];
  if (columns.type) parts.push("type");
  if (columns.source_type) parts.push("source_type");
  if (columns.sensitivity_tier) parts.push("sensitivity_tier");
  return parts.join(", ");
}

/** Query-side restricted filter. NULL tiers are kept (a NULL is not restricted). */
export function visible<Q extends { or(filters: string): Q }>(query: Q, columns: Columns): Q {
  let q = query;
  if (columns.sensitivity_tier) {
    q = q.or("sensitivity_tier.is.null,sensitivity_tier.neq.restricted");
  }
  q = q.or("metadata->>sensitivity_tier.is.null,metadata->>sensitivity_tier.neq.restricted");
  return q;
}

const isRestrictedValue = (value: unknown): boolean =>
  typeof value === "string" && value.trim().toLowerCase() === "restricted";

/** Code-side restricted check, applied to every row before it is used. */
export function isRestricted(row: {
  sensitivity_tier?: unknown;
  metadata?: unknown;
  meta_tier?: unknown;
}): boolean {
  if (isRestrictedValue(row.sensitivity_tier) || isRestrictedValue(row.meta_tier)) return true;
  const metadata = row.metadata;
  if (typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)) {
    return isRestrictedValue((metadata as Record<string, unknown>).sensitivity_tier);
  }
  return false;
}

/** The row's source for counts and labels: the column, else metadata. */
export function rowSource(row: {
  source_type?: unknown;
  metadata?: unknown;
  meta_source_type?: unknown;
  meta_source?: unknown;
}): unknown {
  if (typeof row.source_type === "string" && row.source_type.trim() !== "") return row.source_type;
  const metadata = typeof row.metadata === "object" && row.metadata !== null
    ? row.metadata as Record<string, unknown>
    : {};
  for (const value of [
    row.meta_source_type,
    row.meta_source,
    metadata.source_type,
    metadata.source,
  ]) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

export interface Window {
  /** Inclusive UTC instant. */
  readonly start: string;
  /** Exclusive UTC instant. */
  readonly end: string;
}

/** Rows scanned for a breakdown; PostgREST's default page cap. */
export const SCAN_CAP = 1000;

export interface Breakdown {
  /** Matching rows the query counted, less restricted rows the code check removed. */
  readonly total: number;
  /** Rows the breakdown was computed from (at most SCAN_CAP). */
  readonly scanned: number;
  readonly byType: ReadonlyMap<unknown, number>;
  readonly bySource: ReadonlyMap<unknown, number>;
}

/**
 * Counts by type and source of the visible rows whose `field` falls in the window. With
 * `createdBefore`, only rows created before that instant (the "updated, not new" set).
 */
export async function scanBreakdown(
  db: SupabaseClient,
  columns: Columns,
  field: "created_at" | "updated_at",
  window: Window,
  createdBefore: string | null = null,
): Promise<Breakdown> {
  let query = db
    .from("thoughts")
    .select(selectScan(columns), { count: "exact" })
    .gte(field, window.start)
    .lt(field, window.end);
  if (createdBefore !== null) query = query.lt("created_at", createdBefore);
  query = visible(query, columns).order(field, { ascending: true }).order("id").limit(SCAN_CAP);
  const { data, error, count } = await query;
  if (error) throw new Error(`thoughts scan failed: ${error.message}`);
  const rows = (data ?? []) as unknown as ScanRow[];
  const byType = new Map<unknown, number>();
  const bySource = new Map<unknown, number>();
  let dropped = 0;
  for (const row of rows) {
    if (isRestricted(row)) {
      dropped += 1;
      continue;
    }
    const type = columns.type ? row.type ?? null : undefined;
    if (type !== undefined) byType.set(type, (byType.get(type) ?? 0) + 1);
    const source = rowSource(row);
    bySource.set(source, (bySource.get(source) ?? 0) + 1);
  }
  return {
    total: Math.max(0, (count ?? rows.length) - dropped),
    scanned: rows.length - dropped,
    byType,
    bySource,
  };
}

/** Visible full rows whose `field` falls in the window, in `field` order, at most `limit`. */
export async function readWindow(
  db: SupabaseClient,
  columns: Columns,
  field: "created_at" | "updated_at",
  window: Window,
  options: {
    limit: number;
    ascending: boolean;
    createdBefore?: string | null;
    types?: readonly string[] | null;
    orderByImportance?: boolean;
  },
): Promise<ThoughtRow[]> {
  let query = db
    .from("thoughts")
    .select(selectFull(columns))
    .gte(field, window.start)
    .lt(field, window.end);
  if (options.createdBefore) query = query.lt("created_at", options.createdBefore);
  if (options.types && options.types.length > 0 && columns.type) {
    query = query.in("type", [...options.types]);
  }
  query = visible(query, columns);
  if (options.orderByImportance && columns.importance) {
    query = query.order("importance", { ascending: false, nullsFirst: false });
  }
  query = query
    .order(field, { ascending: options.ascending })
    .order("id", { ascending: true })
    .limit(options.limit);
  const { data, error } = await query;
  if (error) throw new Error(`thoughts read failed: ${error.message}`);
  return ((data ?? []) as unknown as ThoughtRow[]).filter((row) => !isRestricted(row));
}

/** `%` `_` and `\` escaped for a LIKE pattern. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

export interface TopicResult {
  readonly rows: ThoughtRow[];
  /** `hybrid` when search_thoughts_hybrid answered, `text` for the plain-text fallback. */
  readonly via: "hybrid" | "text";
}

/**
 * Thoughts about `topic`: `search_thoughts_hybrid` (schemas/hybrid-search) with no embedding,
 * so only its full-text arm runs and no model is called; when that function is not installed or
 * fails, a case-insensitive substring match ranked by importance then recency.
 */
export async function readTopic(
  db: SupabaseClient,
  columns: Columns,
  topic: string,
  limit: number,
): Promise<TopicResult> {
  const hybrid = await db.rpc("search_thoughts_hybrid", {
    query_text: topic,
    query_embedding: null,
    match_count: limit,
    filters: {},
  });
  if (!hybrid.error) {
    const rows = ((hybrid.data ?? []) as ThoughtRow[])
      .filter((row) => !isRestricted(row))
      .map((row) => ({
        ...row,
        // The function does not return updated_at; keep the row shape honest.
        updated_at: null,
      }));
    return { rows, via: "hybrid" };
  }
  let query = db
    .from("thoughts")
    .select(selectFull(columns))
    .ilike("content", `%${escapeLike(topic)}%`);
  query = visible(query, columns);
  if (columns.importance) query = query.order("importance", { ascending: false, nullsFirst: false });
  query = query.order("created_at", { ascending: false }).order("id").limit(limit);
  const { data, error } = await query;
  if (error) throw new Error(`topic read failed: ${error.message}`);
  return {
    rows: ((data ?? []) as unknown as ThoughtRow[]).filter((row) => !isRestricted(row)),
    via: "text",
  };
}
