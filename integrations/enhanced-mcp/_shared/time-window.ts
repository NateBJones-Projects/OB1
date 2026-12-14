/**
 * The `when` argument: a time phrase ("last week", "since March 3") resolved by the vendored
 * time-phrase resolver (`./time-phrases.ts`, from recipes/time-phrases) in the zone named by the
 * `BRAIN_TIMEZONE` setting. The resolver never guesses: an unknown phrase is refused with its
 * reason, and a missing or invalid zone is refused rather than defaulted.
 */

import { isValidTimeZone, resolveTimePhrase, type TimePhraseRange } from "./time-phrases.ts";

/** A resolved window: start inclusive, end exclusive, both UTC instants or null (open). */
export interface TimeWindow {
  readonly phrase: string;
  readonly startInstant: string | null;
  readonly endInstant: string | null;
  readonly description: string;
  readonly range: TimePhraseRange;
}

export type Resolved<T> = { ok: true; value: T } | { ok: false; message: string };

/** The zone from `BRAIN_TIMEZONE`, or a refusal naming the setting. */
export function brainTimeZone(): Resolved<string> {
  const zone = (Deno.env.get("BRAIN_TIMEZONE") ?? "").trim();
  if (zone === "") {
    return {
      ok: false,
      message:
        "Time phrases need the BRAIN_TIMEZONE setting (an IANA zone such as America/New_York); " +
        "it is not set, so the phrase was not guessed at. Set it, or pass start_date/end_date.",
    };
  }
  if (!isValidTimeZone(zone)) {
    return {
      ok: false,
      message: `BRAIN_TIMEZONE "${zone}" is not a known IANA time zone (for example America/New_York).`,
    };
  }
  return { ok: true, value: zone };
}

const REASONS: Readonly<Record<string, string>> = {
  empty: "the phrase is empty",
  too_long: "the phrase is too long",
  unrecognized: "the phrase is not one the resolver understands",
  unknown_anchor: "the phrase names a moment the resolver does not know",
  invalid_date: "the phrase names a date that does not exist",
  out_of_range: "the phrase resolves outside the supported years",
  inverted_range: "the phrase ends before it starts",
};

/** Resolve one phrase now, in the BRAIN_TIMEZONE zone. */
export function resolvePhraseNow(phrase: string): Resolved<TimePhraseRange> {
  const zone = brainTimeZone();
  if (!zone.ok) return zone;
  const result = resolveTimePhrase(phrase, { nowMs: Date.now(), timeZone: zone.value });
  if (!result.ok) {
    return {
      ok: false,
      message:
        `Could not resolve the time phrase "${phrase}": ${REASONS[result.reason] ?? result.reason} ` +
        `(reason: ${result.reason}; today is ${result.today} in ${zone.value}). ` +
        "Try a phrase such as \"last week\", \"yesterday\", \"in September\" or \"since 2026-03-01\".",
    };
  }
  return { ok: true, value: result.range };
}

/**
 * The `when` argument of a search or list tool. Absent: no window. Present together with an
 * explicit start_date or end_date: refused, because the two could disagree and neither should
 * silently win.
 */
export function resolveWhen(
  when: unknown,
  hasExplicitDates: boolean,
): Resolved<TimeWindow | null> {
  if (when === undefined || when === null) return { ok: true, value: null };
  const phrase = typeof when === "string" ? when.trim() : "";
  if (phrase === "") return { ok: false, message: "when must be a non-empty time phrase" };
  if (hasExplicitDates) {
    return {
      ok: false,
      message:
        "Pass either when or start_date/end_date, not both: they could disagree, so neither is chosen.",
    };
  }
  const range = resolvePhraseNow(phrase);
  if (!range.ok) return range;
  return {
    ok: true,
    value: {
      phrase,
      startInstant: range.value.startInstant,
      endInstant: range.value.endInstant,
      description: range.value.description,
      range: range.value,
    },
  };
}

/**
 * The last representable timestamptz before an exclusive end instant (1 microsecond earlier), for
 * filters whose end bound is inclusive (`created_at <= end_date`), so a row stamped exactly at the
 * end instant is not included.
 */
export function inclusiveEndBefore(endInstant: string): string {
  const ms = Date.parse(endInstant) - 1;
  return new Date(ms).toISOString().replace(/Z$/u, "999Z");
}

/** True when a row's created_at lies in the window (start inclusive, end exclusive). */
export function inWindow(createdAt: unknown, window: TimeWindow | null): boolean {
  if (!window) return true;
  const at = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(at)) return false;
  if (window.startInstant && at < Date.parse(window.startInstant)) return false;
  if (window.endInstant && at >= Date.parse(window.endInstant)) return false;
  return true;
}

/**
 * The date filter keys for an RPC whose start bound is inclusive and end bound inclusive
 * (`start_date` / `end_date`).
 */
export function windowFilter(window: TimeWindow): Record<string, string> {
  const filter: Record<string, string> = {};
  if (window.startInstant) filter.start_date = window.startInstant;
  if (window.endInstant) filter.end_date = inclusiveEndBefore(window.endInstant);
  return filter;
}
