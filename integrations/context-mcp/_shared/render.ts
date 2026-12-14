/**
 * Rendering for the Context MCP server: windows, excerpts, one line per thought, and the budgeted
 * context pack. Pure functions apart from reading BRAIN_TIMEZONE and QUOTE_FENCE settings.
 *
 * The order of operations for any thought text is fixed: take the excerpt (collapse whitespace,
 * turn square brackets into parentheses, cut to length), then fence it. A cut never lands inside
 * a fence, and the fence is always whole.
 */

import { rowFence } from "./fence.ts";
import { safeLabel } from "./fence.ts";
import { isValidTimeZone, resolveTimePhrase } from "./time-phrases.ts";
import { rowSource, type ThoughtRow, type Window } from "./reads.ts";

// ── Time zone and windows ─────────────────────────────────────────────────

export interface Zone {
  /** IANA zone id used for days and clock times. */
  readonly id: string;
  /** True when it came from the call or BRAIN_TIMEZONE, false for the UTC fallback. */
  readonly configured: boolean;
}

export class InputError extends Error {}

/** The call's `timezone`, else BRAIN_TIMEZONE, else UTC (not configured). */
export function zoneFor(argument: string | undefined): Zone {
  const raw = (argument ?? Deno.env.get("BRAIN_TIMEZONE") ?? "").trim();
  if (raw === "") return { id: "UTC", configured: false };
  if (!isValidTimeZone(raw)) {
    throw new InputError(`"${safeLabel(raw)}" is not an IANA time zone (e.g. America/New_York)`);
  }
  return { id: raw, configured: true };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/u;

/** An ISO instant with an explicit offset, as a UTC ISO string; null when it is not one. */
export function parseInstant(value: string): string | null {
  const trimmed = value.trim();
  if (!ISO_INSTANT.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * A window from an ISO instant or a time phrase ("yesterday", "last week", "2026-12-01").
 * A phrase needs a configured zone: the call's `timezone` or BRAIN_TIMEZONE.
 */
export function windowFromText(
  text: string,
  zone: Zone,
  nowMs: number,
): { window: Window; description: string } {
  const instant = parseInstant(text);
  if (instant !== null) {
    return {
      window: { start: instant, end: new Date(nowMs).toISOString() },
      description: `since ${instant}`,
    };
  }
  if (!zone.configured) {
    throw new InputError(
      "a time phrase needs a time zone: pass timezone (e.g. America/New_York) or set the " +
        "BRAIN_TIMEZONE secret, or give an ISO instant with an offset instead",
    );
  }
  const resolved = resolveTimePhrase(text, { nowMs, timeZone: zone.id });
  if (!resolved.ok) {
    throw new InputError(`could not read the time phrase (${resolved.reason})`);
  }
  const range = resolved.range;
  const start = range.startInstant ?? "1970-01-01T00:00:00.000Z";
  const end = range.endInstant ?? new Date(nowMs).toISOString();
  return { window: { start, end }, description: range.description };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "long",
    });
    formatters.set(zone, found);
  }
  return found;
}

/** `{ day: "2026-12-13", time: "14:05", weekday: "Sunday" }` in the zone. */
export function localParts(iso: string, zone: string): { day: string; time: string; weekday: string } {
  const parts = Object.fromEntries(
    formatter(zone).formatToParts(new Date(Date.parse(iso))).map((p) => [p.type, p.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: parts.weekday ?? "",
  };
}

// ── Excerpts and lines ────────────────────────────────────────────────────

/**
 * The text a line shows: control characters and runs of whitespace (newlines included) collapsed
 * to one space, square brackets turned into parentheses so text cannot forge a `[t:<id>]`
 * reference, then cut to `max` characters with `...`. Cut before any fence is applied.
 */
export function excerpt(content: string, max: number): string {
  const clean = content
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\[/gu, "(")
    .replace(/\]/gu, ")")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...clean];
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(1, max - 3)).join("").trimEnd()}...`;
}

/** The prefix of a line: time, change, type, id and source, all bare tokens. */
export function linePrefix(
  row: ThoughtRow,
  parts: { when: string; change?: string },
  showType: boolean,
): string {
  const bits = [parts.when];
  if (parts.change) bits.push(parts.change);
  if (showType) bits.push(safeLabel(row.type, "untyped"));
  bits.push(`[t:${row.id}]`);
  bits.push(`(${safeLabel(rowSource(row), "no source")})`);
  return bits.join(" ");
}

/**
 * One rendered line for a row: `prefix: excerpt` when the row is bare, `prefix:` then the fenced
 * excerpt on its own lines when it is fenced, or null when the row is withheld.
 */
export function renderLine(row: ThoughtRow, prefix: string, maxChars: number): string | null {
  const fence = rowFence({
    id: row.id,
    sourceType: "source_type" in row ? row.source_type : undefined,
    metadata: row.metadata,
  });
  if (fence === null) return null;
  const text = fence.text(excerpt(row.content ?? "", maxChars));
  return fence.fenced ? `${prefix}:\n${text}` : `${prefix}: ${text}`;
}

/** `type 3, task 2, (none) 1`: most first, then by label. Labels pass `safeLabel`. */
export function formatCounts(counts: ReadonlyMap<unknown, number>, missing: string): string {
  const merged = new Map<string, number>();
  for (const [key, value] of counts) {
    const label = safeLabel(key, missing);
    merged.set(label, (merged.get(label) ?? 0) + value);
  }
  return [...merged.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([label, value]) => `${label} ${value}`)
    .join(", ");
}

// ── The budgeted pack ─────────────────────────────────────────────────────

export interface PackSection {
  readonly key: string;
  readonly heading: string;
  readonly rows: readonly ThoughtRow[];
}

export interface PackResult {
  readonly text: string;
  readonly included: { id: string; section: string; created_at: string; shortened: boolean }[];
  readonly leftOut: Record<string, number>;
  readonly withheld: number;
}

/** Longest excerpt a pack line starts from, and the shortest it is cut to before being dropped. */
export const PACK_EXCERPT_CHARS = 300;
export const PACK_MIN_EXCERPT_CHARS = 40;

function footerText(leftOut: Record<string, number>, sections: readonly PackSection[], withheld: number): string {
  const parts = sections
    .filter((section) => (leftOut[section.key] ?? 0) > 0)
    .map((section) => `${leftOut[section.key]} ${section.key}`);
  const head = parts.length === 0
    ? "Left out to fit the budget: nothing."
    : `Left out to fit the budget: ${parts.join(", ")}.`;
  return withheld > 0 ? `${head} Withheld (no usable id): ${withheld}.` : head;
}

/**
 * Builds the pack inside `budget` characters, counted on the final text after fencing. The header
 * and a worst-case footer are reserved first. Each row is rendered (excerpt cut, then fenced) and
 * added whole when it fits; when it does not, its excerpt is cut shorter (before fencing) down to
 * PACK_MIN_EXCERPT_CHARS, and if even that does not fit the row is left out and counted. A row
 * already shown in an earlier section is not repeated. The result is checked once more against
 * the budget; if it is still over (only possible with a header longer than the budget), the pack
 * is replaced by a plain note naming everything left out.
 */
export function assemblePack(
  header: string,
  sections: readonly PackSection[],
  budget: number,
  prefixOf: (row: ThoughtRow) => string,
): PackResult {
  const leftOut: Record<string, number> = {};
  for (const section of sections) leftOut[section.key] = 0;
  const included: PackResult["included"] = [];
  const seen = new Set<string>();
  let withheld = 0;

  // Worst case footer: every section with a 6-digit count, plus the withheld clause.
  const worst: Record<string, number> = {};
  for (const section of sections) worst[section.key] = 999_999;
  const reserve = footerText(worst, sections, 999_999).length + 2;

  const blocks: string[] = [header];
  let used = header.length + reserve;

  for (const section of sections) {
    let headingShown = false;
    const headingCost = 2 + section.heading.length; // blank line + heading
    for (const row of section.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const prefix = prefixOf(row);
      const fits = (line: string) =>
        used + 1 + line.length + (headingShown ? 0 : headingCost) <= budget;
      let line = renderLine(row, prefix, PACK_EXCERPT_CHARS);
      if (line === null) {
        withheld += 1;
        continue;
      }
      let shortened = false;
      if (!fits(line)) {
        // Binary search the longest excerpt (cut before fencing) that still fits.
        let low = PACK_MIN_EXCERPT_CHARS;
        let high = PACK_EXCERPT_CHARS - 1;
        let best: string | null = null;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const candidate = renderLine(row, prefix, mid);
          if (candidate !== null && fits(candidate)) {
            best = candidate;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        if (best === null) {
          leftOut[section.key] += 1;
          continue;
        }
        line = best;
        shortened = true;
      }
      if (!headingShown) {
        blocks.push(`\n${section.heading}`);
        used += headingCost;
        headingShown = true;
      }
      blocks.push(line);
      used += 1 + line.length;
      included.push({ id: row.id, section: section.key, created_at: row.created_at, shortened });
    }
  }

  blocks.push(`\n${footerText(leftOut, sections, withheld)}`);
  let text = blocks.join("\n");
  if (text.length > budget) {
    // Only reachable when the header alone is over the budget. No thought text is kept.
    const dropped: Record<string, number> = {};
    for (const section of sections) {
      dropped[section.key] = section.rows.length;
    }
    text = `Context pack: budget too small. ${footerText(dropped, sections, 0)}`;
    if (text.length > budget) text = text.slice(0, budget);
    return { text, included: [], leftOut: dropped, withheld: 0 };
  }
  return { text, included, leftOut, withheld };
}
