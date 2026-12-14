/**
 * Quote-fence wiring for the Enhanced MCP server.
 *
 * Every tool that returns thought text runs it through here. The decision per row (bare, fenced,
 * withheld) comes from the vendored `quote-fence.ts` library; this module adds the switch, the
 * metadata walk and the entity-card fence.
 *
 * Settings (Edge Function secrets):
 *   QUOTE_FENCE                 on by default. Only an explicit off value (off, false, 0, no,
 *                               disabled) turns it off; anything else, unknown values included,
 *                               keeps it on.
 *   QUOTE_FENCE_OWNER_SOURCES   optional comma list of extra source_type values returned bare
 *                               (added to the library's owner list; cannot remove from it).
 */

import {
  fenceText,
  fenceTextAt,
  quoteDecision,
  quoteRef,
  unquoteText,
  type QuoteRow,
} from "./quote-fence.ts";

const OFF_VALUES = new Set(["off", "false", "0", "no", "disabled"]);

/** True unless the value is an explicit off word. Missing or unknown means on. */
export function parseQuoteFenceSetting(value: string | null | undefined): boolean {
  if (typeof value !== "string") return true;
  return !OFF_VALUES.has(value.trim().toLowerCase());
}

/** `a, b ,c` to `["a", "b", "c"]`; empty items dropped. */
export function parseOwnerSources(value: string | null | undefined): string[] {
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter((item) => item !== "");
}

/** Read per call, so a changed secret takes effect on the next request. */
export function quoteFenceOn(): boolean {
  return parseQuoteFenceSetting(Deno.env.get("QUOTE_FENCE"));
}

export function ownerSources(): string[] {
  return parseOwnerSources(Deno.env.get("QUOTE_FENCE_OWNER_SOURCES"));
}

// ── Metadata walk ─────────────────────────────────────────────────────────

/**
 * Keys whose string values stay bare in a fenced row's metadata when the value is a plain token:
 * identifiers, closed vocabularies and timestamps the system writes. Any other string is fenced.
 */
const BARE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "uuid",
  "slug",
  "type",
  "kind",
  "status",
  "source",
  "source_type",
  "sensitivity_tier",
  "tier",
  "entity_type",
  "other_entity_type",
  "relation",
  "direction",
  "mention_role",
  "provider",
  "platform",
  "language",
  "version",
  "date",
]);
const BARE_KEY_SUFFIXES = ["_id", "_ids", "_uuid", "_at", "_date"];
const BARE_TOKEN = /^[A-Za-z0-9_.:/+@-]{1,128}$/u;
const TYPED_SHAPES: readonly RegExp[] = [
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/u,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
  /^-?\d{1,20}(?:\.\d{1,20})?$/u,
];

function bareLeaf(key: string | null, value: string): boolean {
  if (value === "") return true;
  if (TYPED_SHAPES.some((shape) => shape.test(value))) return true;
  if (key === null) return false;
  const bareKey = BARE_KEYS.has(key) || BARE_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix));
  return bareKey && BARE_TOKEN.test(value);
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The value with every string leaf that is not bare replaced by `fence(leaf)`. Keys, numbers,
 * booleans and nulls are kept; arrays and objects keep their shape.
 */
export function fenceLeaves<T>(value: T, fence: (text: string) => string): T {
  const walk = (node: unknown, key: string | null): unknown => {
    if (typeof node === "string") return bareLeaf(key, node) ? node : fence(node);
    if (Array.isArray(node)) return node.map((item) => walk(item, key));
    if (isPlainRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v, k);
      return out;
    }
    return node;
  };
  return walk(value, null) as T;
}

// ── Per-row fence ─────────────────────────────────────────────────────────

export interface RowFence {
  /** True when this row's text comes back fenced (multi-line block). */
  readonly fenced: boolean;
  /** The text as it should be returned: bare, or one fenced block. */
  text(value: string): string;
  /** The row's metadata (or any derived value) with every non-bare string leaf fenced. */
  leaves<T>(value: T): T;
}

const BARE: RowFence = Object.freeze({
  fenced: false,
  text: (value: string) => value,
  leaves: <T>(value: T) => value,
});

/**
 * How one thought row's text is returned, or null when it is withheld (no usable uuid to mark it
 * with). `row.sourceType` must be the `source_type` column when the query has it; leave it
 * undefined when the query does not return it, and the library fences the row.
 */
export function rowFence(row: QuoteRow): RowFence | null {
  if (!quoteFenceOn()) return BARE;
  const decision = quoteDecision(row, { extraOwnerSources: ownerSources() });
  if (decision.kind === "withhold") return null;
  if (decision.kind === "plain") return BARE;
  const fence = (value: string) => fenceText(value, decision.sourceType, decision.id);
  return Object.freeze({
    fenced: true,
    text: fence,
    leaves: <T>(value: T) => fenceLeaves(value, fence),
  });
}

/**
 * Entity text (names, aliases, entity metadata) has no per-row source: it is extracted from
 * thoughts of any origin, so it is always fenced under `entity:<id>` while the switch is on.
 */
export function entityLeaves<T>(value: T, entityId: unknown): T {
  if (!quoteFenceOn()) return value;
  const ref = quoteRef("entity", String(entityId ?? "-"));
  return fenceLeaves(value, (text) => fenceTextAt(text, "entity", ref));
}

/** `prefix text` for a bare preview, `prefix` then the block on its own lines for a fenced one. */
export function previewLine(prefix: string, text: string, fenced: boolean): string {
  return fenced ? `${prefix}\n${text}` : `${prefix} ${text}`;
}

/** A one-line note naming how many rows were withheld, or "" when none were. */
export function withheldNote(count: number): string {
  return count > 0
    ? `(${count} result(s) withheld: no usable id to mark their quoted text.)`
    : "";
}

/** The write side: strip an echoed fence before anything reads the content. */
export function stripEchoedFence(value: string): string {
  return quoteFenceOn() ? unquoteText(value) : value;
}
