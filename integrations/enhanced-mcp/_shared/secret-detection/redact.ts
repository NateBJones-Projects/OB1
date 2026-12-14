// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// The secret redactor: one function over a request's whole envelope (every free-text field a write
// path persists), answering the sanitized fields and per-kind counts.
//
// The placeholder is `⟦redacted:<kind>#<n>⟧`: the kind id and the ordinal of that kind within the
// envelope, nothing derived from the value (no hash: a hash of a nine-digit SSN is a lookup table
// away from the value). The context word stays, so "SSN: ⟦redacted:ssn#1⟧" still reads.
//
// Redaction is idempotent: a placeholder matches no rule, a span that would overlap a placeholder
// keeps only its pieces outside it, and a kind's ordinals continue after the highest one already in
// the envelope, so an earlier stage's partial redaction run through the redactor again neither
// renames nor re-counts what is there.
//
// Pure and local like the detector: no I/O, no clock, no randomness, and nothing it answers or
// throws carries a value. Overlapping spans merge into one, so no fragment of a value survives at
// the edge of another kind's span.

import {
  type FoundSpans,
  REDACTION_RULES,
  type RedactionSpan,
  SpanIndex,
} from "./redaction-rules.ts";
import {
  REDACTION_KINDS,
  type RedactedEnvelope,
  type RedactionCount,
  type RedactionKind,
} from "./types.ts";

/** Changes whenever a redaction rule changes, so a stored count says which rules produced it. */
export const SECRET_REDACTION_VERSION = "secret-redaction-v1";

/** The most text one envelope redacts, summed; the same bound as the detector's scan. */
export const SECRET_REDACTION_MAX_CHARS = 4 * 1024 * 1024;

/** A placeholder this module wrote, with its kind and ordinal captured. */
const PLACEHOLDER = /⟦redacted:(?<kind>[a-z][a-z0-9_]{0,47})#(?<ordinal>[1-9][0-9]{0,5})⟧/gu;

const KIND_SET: ReadonlySet<string> = new Set(REDACTION_KINDS);

/** Why the redactor would not answer; the message never holds input. */
export class SecretRedactionError extends Error {
  constructor(readonly code: "unscannable" | "over_scan_limit") {
    super(code);
    this.name = "SecretRedactionError";
  }
}

export function redactionPlaceholder(kind: RedactionKind, ordinal: number): string {
  return `⟦redacted:${kind}#${ordinal}⟧`;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

/** Spans of one text, merged where they overlap or touch and cut around existing placeholders. */
function spansOf(
  text: string,
  kinds: ReadonlySet<RedactionKind>,
  protectedRanges: readonly Range[],
): RedactionSpan[] {
  const found: RedactionSpan[] = [];
  let all = new SpanIndex([]);
  let cards = new SpanIndex([]);
  const view: FoundSpans = {
    overlaps: (start, end) => all.hits(start, end),
    cardNear: (start, end, distance) => cards.hits(start - distance, end + distance, true),
  };
  for (const rule of REDACTION_RULES) {
    const before = found.length;
    for (const candidate of rule.find(text, view)) {
      if (kinds.has(candidate.kind) && candidate.end > candidate.start) found.push(candidate);
    }
    if (found.length === before) continue;
    all = new SpanIndex(found);
    if (rule.kind === "card_number")
      cards = new SpanIndex(found.filter((item) => item.kind === "card_number"));
  }
  if (found.length === 0) return [];
  // Merge: the merged span reports the kind of its longest member, the earliest rule on a tie.
  const ordered = found
    .map((item, order) => ({ item, order }))
    .sort((a, b) => a.item.start - b.item.start || b.item.end - a.item.end || a.order - b.order);
  const merged: { start: number; end: number; kind: RedactionKind; best: number }[] = [];
  for (const { item } of ordered) {
    const last = merged[merged.length - 1];
    const length = item.end - item.start;
    if (last !== undefined && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
      if (length > last.best) {
        last.kind = item.kind;
        last.best = length;
      }
    } else merged.push({ start: item.start, end: item.end, kind: item.kind, best: length });
  }
  // Cut around placeholders already in the text: only pieces with a letter or digit remain.
  const pieces: RedactionSpan[] = [];
  for (const piece of merged) {
    let cursor = piece.start;
    for (const range of protectedRanges) {
      if (range.end <= cursor || range.start >= piece.end) continue;
      if (range.start > cursor) pieces.push({ start: cursor, end: range.start, kind: piece.kind });
      cursor = Math.max(cursor, range.end);
    }
    if (cursor < piece.end) pieces.push({ start: cursor, end: piece.end, kind: piece.kind });
  }
  return pieces.filter((piece) => /[\p{L}\p{N}]/u.test(text.slice(piece.start, piece.end)));
}

function placeholderRanges(text: string): Range[] {
  const ranges: Range[] = [];
  for (const match of text.matchAll(PLACEHOLDER)) {
    const start = match.index ?? 0;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}

/**
 * Checks an envelope before a redactor reads it: a list of strings no longer than
 * `SECRET_REDACTION_MAX_CHARS` in all, else `SecretRedactionError`.
 */
export function assertRedactableEnvelope(fields: readonly string[]): void {
  if (!Array.isArray(fields)) throw new SecretRedactionError("unscannable");
  let total = 0;
  for (const field of fields as readonly unknown[]) {
    if (typeof field !== "string") throw new SecretRedactionError("unscannable");
    total += field.length;
  }
  if (total > SECRET_REDACTION_MAX_CHARS) throw new SecretRedactionError("over_scan_limit");
}

/** The highest placeholder ordinal of each kind already in the envelope, so new ones continue. */
export function placeholderOrdinals(fields: readonly string[]): Map<RedactionKind, number> {
  const next = new Map<RedactionKind, number>();
  for (const field of fields) {
    for (const match of field.matchAll(PLACEHOLDER)) {
      const kind = match.groups?.kind ?? "";
      if (!KIND_SET.has(kind)) continue;
      const ordinal = Number(match.groups?.ordinal ?? "0");
      const current = next.get(kind as RedactionKind) ?? 0;
      if (ordinal > current) next.set(kind as RedactionKind, ordinal);
    }
  }
  return next;
}

/**
 * Redacts every field of one envelope. `kinds` limits the catalogue (an early stage may pass
 * `SHAPE_REDACTION_KINDS`); absent, every kind runs. Throws `SecretRedactionError` when the input
 * is not a list of strings or is longer than `SECRET_REDACTION_MAX_CHARS`, so a caller refuses
 * rather than stores what it could not scan.
 */
export function redactEnvelope(
  fields: readonly string[],
  options: { readonly kinds?: readonly RedactionKind[] } = {},
): RedactedEnvelope {
  assertRedactableEnvelope(fields);
  const kinds: ReadonlySet<RedactionKind> = new Set(options.kinds ?? REDACTION_KINDS);

  // Ordinals continue after the highest one of each kind already in the envelope.
  const next = placeholderOrdinals(fields);
  const protectedByField = fields.map((field) => placeholderRanges(field));
  const counts = new Map<RedactionKind, number>();
  const out = fields.map((field, index) => {
    const spans = spansOf(field, kinds, protectedByField[index] ?? []);
    if (spans.length === 0) return field;
    let result = "";
    let cursor = 0;
    for (const piece of spans) {
      const ordinal = (next.get(piece.kind) ?? 0) + 1;
      next.set(piece.kind, ordinal);
      counts.set(piece.kind, (counts.get(piece.kind) ?? 0) + 1);
      result += field.slice(cursor, piece.start) + redactionPlaceholder(piece.kind, ordinal);
      cursor = piece.end;
    }
    return result + field.slice(cursor);
  });
  const redactions: RedactionCount[] = [];
  for (const kind of REDACTION_KINDS) {
    const count = counts.get(kind);
    if (count !== undefined) redactions.push(Object.freeze({ kind, count }));
  }
  return Object.freeze({ fields: Object.freeze(out), redactions: Object.freeze(redactions) });
}

/**
 * Whether one text holds a value the catalogue would redact. Identity claims (a client id, an
 * author id, a record key) can be refused on this before they are hashed, because a
 * hash of a secret is still a secret-derived value. Never throws: an unscannable value answers
 * true, so the claim is refused.
 */
export function containsRedactableSecret(text: string): boolean {
  try {
    return redactEnvelope([text]).redactions.length > 0;
  } catch {
    return true;
  }
}

/** The redaction kinds a sanitized text carries placeholders for, unique, in catalogue order. */
export function redactedKindsIn(fields: readonly string[]): readonly RedactionKind[] {
  const seen = new Set<string>();
  for (const field of fields)
    for (const match of field.matchAll(PLACEHOLDER)) seen.add(match.groups?.kind ?? "");
  return Object.freeze(REDACTION_KINDS.filter((kind) => seen.has(kind)));
}
