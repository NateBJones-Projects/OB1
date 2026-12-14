// Vendored from recipes/time-phrases v1.0.0; keep byte-identical below this line.
// time-phrases.ts -- version 1.0.0 (TIME_PHRASES_VERSION below)
// Canonical copy: recipes/time-phrases. Vendor it as one plain file; it has no imports.
//
// Deterministic time-phrase resolver. A phrase such as "yesterday", "last week", "in September" or
// "since the launch" becomes a range in a time zone the caller names, ready for date filters. No
// model call, no clock read, no locale lookup: the caller supplies `nowMs` and an IANA `timeZone`
// (for example "America/New_York" or "Australia/Sydney"), so one phrase, one instant and one zone
// always give one answer. Zone arithmetic uses `Intl.DateTimeFormat` only; there are no dependencies.
//
// Contract the filters rely on:
//   - A bound that names whole days is a date-only string (`YYYY-MM-DD`). `startDate` is the first
//     local day and `endDate` the last local day, both inclusive, because a date-only filter bound
//     covers the whole local day. On a clock-change day that day is 23 or 25 hours long (in
//     America/New_York, March 8 2026 and November 1 2026), and the instants below say exactly where
//     it begins.
//   - A bound that names an exact moment (an anchor such as "the launch") is a UTC instant
//     (`...Z`) and is inclusive, for `startDate` and `endDate` alike.
//   - `startInstant` is inclusive and `endInstant` is exclusive, always UTC instants, so a caller
//     that filters on timestamps does not repeat the calendar arithmetic.
//   - An open bound is `null`.
//
// Grammar (case-insensitive; commas and full stops are ignored; "in", "on", "during", "over",
// "within", "for" before a phrase and "the" are ignored):
//   today, yesterday, tomorrow, day before yesterday, day after tomorrow
//   this | last | next week | month | year (a calendar unit; weeks run Monday to Sunday)
//   past week | month | year (the same length ending today; see "last N")
//   last N days | weeks | months | years (the N units before today, through today)
//   N days | weeks | months | years ago (the whole day, week, month or year that far back)
//   monday ... sunday, last <weekday>, next <weekday> (a bare weekday is the latest one up to today)
//   january ... december (also jan, sep, sept, ...), this | last | next <month>, <month> <year>
//   <month> <day>[, <year>], <day> <month> [<year>], YYYY-MM-DD, YYYY-MM, M/D/YYYY, YYYY
//     (a month, or a month and day, with no year is the latest one up to today)
//   since | from | after | before | until | till | through | up to <any of the above, or an anchor>
//   between <A> and <B>, from <A> to <B>
// Anything else is refused with a reason; the resolver never guesses.

export const TIME_PHRASES_VERSION = "1.0.0" as const;

/** Years the resolver will produce: far outside any corpus, and keeps `Date.UTC` honest. */
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const MAX_PHRASE_LENGTH = 200;
const MAX_ROLLING = {
  day: 36_500,
  week: 5_200,
  month: 1_200,
  year: 100,
} as const;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

export interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export const TIME_PHRASE_REFUSALS = [
  "empty",
  "too_long",
  "unrecognized",
  "unknown_anchor",
  "invalid_date",
  "out_of_range",
  "inverted_range",
] as const;
export type TimePhraseRefusal = (typeof TIME_PHRASE_REFUSALS)[number];

export interface TimePhraseRange {
  /** First local day (`YYYY-MM-DD`), or a UTC instant for an anchor; `null` when open. */
  readonly startDate: string | null;
  /** Last local day (`YYYY-MM-DD`), or a UTC instant for an anchor; `null` when open. */
  readonly endDate: string | null;
  /** Inclusive start as a UTC instant (local midnight of the first day); `null` when open. */
  readonly startInstant: string | null;
  /** Exclusive end as a UTC instant (local midnight after the last day); `null` when open. */
  readonly endInstant: string | null;
  /** The local calendar day `nowMs` falls on, so a reader can check what "today" meant. */
  readonly today: string;
  /** The zone the range is in, as the caller gave it (for example `America/New_York`). */
  readonly timeZone: string;
  /** One line a person can read back, with weekdays and the zone. */
  readonly description: string;
}

export type TimePhraseResult =
  | { readonly ok: true; readonly range: TimePhraseRange }
  | {
    readonly ok: false;
    readonly reason: TimePhraseRefusal;
    readonly today: string;
  };

export interface ResolveTimePhraseOptions {
  /** The instant "now" means, in epoch milliseconds. Required: the resolver never reads a clock. */
  readonly nowMs: number;
  /**
   * The IANA time zone the phrase is read in, for example "America/New_York". Required: there is
   * no default, because a default would silently depend on the host. An unknown zone throws a
   * `RangeError` whose message starts with `TIME_PHRASE_ZONE_INVALID`.
   */
  readonly timeZone: string;
  /**
   * Named moments the caller knows, for phrases such as "since the launch". A value is a UTC
   * instant with an explicit offset (ISO-8601) or epoch milliseconds; a time with no offset is
   * ignored, because its meaning would depend on the host. Names match case-insensitively with a
   * leading "the", "my" or "our" ignored. Without a matching name the phrase is refused.
   */
  readonly anchors?: Readonly<Record<string, string | number>>;
}

class PhraseRefusal extends Error {
  constructor(readonly reason: TimePhraseRefusal) {
    super(reason);
  }
}

// ---------------------------------------------------------------------------------------------
// Zone arithmetic (Intl only)
// ---------------------------------------------------------------------------------------------

interface Zone {
  /** The zone id as the caller wrote it. */
  readonly id: string;
  readonly format: Intl.DateTimeFormat;
}

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

const zoneCache = new Map<string, Zone>();

/** Look up a zone, building its formatter on first use. Throws `TIME_PHRASE_ZONE_INVALID`. */
function zoneFor(timeZone: string): Zone {
  const cached = zoneCache.get(timeZone);
  if (cached !== undefined) return cached;
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    throw new RangeError(
      "TIME_PHRASE_ZONE_INVALID: a time zone is required, for example America/New_York",
    );
  }
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    throw new RangeError(
      `TIME_PHRASE_ZONE_INVALID: "${timeZone}" is not an IANA time zone this runtime knows`,
    );
  }
  const zone = { id: timeZone, format };
  zoneCache.set(timeZone, zone);
  return zone;
}

/** True when `timeZone` is a zone this runtime can use. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    zoneFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The wall clock in a zone at an instant. */
function wallClock(zone: Zone, ms: number): WallClock {
  const out: Record<string, number> = {};
  for (const part of zone.format.formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year ?? Number.NaN,
    month: out.month ?? Number.NaN,
    day: out.day ?? Number.NaN,
    hour: out.hour ?? Number.NaN,
    minute: out.minute ?? Number.NaN,
  };
}

/** The local calendar day an instant falls on in `timeZone`. */
export function civilDateOf(ms: number, timeZone: string): CivilDate {
  const wall = wallClock(zoneFor(timeZone), ms);
  return { year: wall.year, month: wall.month, day: wall.day };
}

function dayNumber(date: CivilDate): number {
  return Math.floor(Date.UTC(date.year, date.month - 1, date.day) / DAY_MS);
}

function fromDayNumber(n: number): CivilDate {
  const date = new Date(n * DAY_MS);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function addDays(date: CivilDate, days: number): CivilDate {
  return fromDayNumber(dayNumber(date) + days);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addMonths(date: CivilDate, months: number): CivilDate {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { year, month, day: Math.min(date.day, daysInMonth(year, month)) };
}

/** 0 is Sunday. */
function weekday(date: CivilDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function isValidCivil(year: number, month: number, day: number): boolean {
  return (
    Number.isInteger(year) &&
    year >= 1000 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function formatCivil(date: CivilDate): string {
  return `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;
}

const WEEKDAY_NAMES = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;

/** Offset of the zone from UTC at an instant, in milliseconds (local minus UTC, whole minutes). */
function offsetMs(zone: Zone, ms: number): number {
  const wall = wallClock(zone, ms);
  const localAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
  );
  return localAsUtc - Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/**
 * The first instant of a local day. The candidates are "UTC midnight minus the offset in force"
 * for the offsets seen a day either side, which covers a clock change at any hour. If midnight
 * itself does not exist (some zones move the clocks at 00:00), the day starts at the first
 * moment that does, so the answer is still the earliest instant on that date.
 */
function localMidnightMs(zone: Zone, date: CivilDate): number {
  const utcMidnight = Date.UTC(date.year, date.month - 1, date.day);
  const target = dayNumber(date);
  const offsets = new Set([
    offsetMs(zone, utcMidnight - DAY_MS),
    offsetMs(zone, utcMidnight),
    offsetMs(zone, utcMidnight + DAY_MS),
  ]);
  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = utcMidnight - offset;
    if (dayNumber(wallClock(zone, candidate)) === target) {
      matches.push(candidate);
    }
  }
  if (matches.length === 0) throw new Error("LOCAL_MIDNIGHT_UNRESOLVED");
  let first: number = Math.min(...matches);
  // A day that starts in a clock gap shows up at 01:00 or later; walk back to the true start.
  for (let step = 0; step < 100; step += 1) {
    const earlier: number = first - 15 * MINUTE_MS;
    if (dayNumber(wallClock(zone, earlier)) !== target) break;
    first = earlier;
  }
  return first;
}

export interface DayBounds {
  /** Inclusive: local midnight at the start of the day. */
  readonly startMs: number;
  /** Exclusive: local midnight at the start of the next day. */
  readonly endMs: number;
}

/**
 * The bounds of one local day given as `YYYY-MM-DD`, for the filters' date-only rule. A day with
 * a clock change spans 23 or 25 hours (or another length, for a zone that shifts by a different
 * amount). `null` for text that is not a real calendar date between 1970 and 2100.
 */
export function dayBounds(date: string, timeZone: string): DayBounds | null {
  const zone = zoneFor(timeZone);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_YEAR || year > MAX_YEAR || !isValidCivil(year, month, day)) {
    return null;
  }
  const civil = { year, month, day };
  return {
    startMs: localMidnightMs(zone, civil),
    endMs: localMidnightMs(zone, addDays(civil, 1)),
  };
}

// ---------------------------------------------------------------------------------------------
// Spans: a run of whole local days
// ---------------------------------------------------------------------------------------------

interface DayRange {
  readonly first: CivilDate;
  readonly last: CivilDate;
}

type Unit = "day" | "week" | "month" | "year";

function unitRange(unit: Unit, reference: CivilDate): DayRange {
  switch (unit) {
    case "day":
      return { first: reference, last: reference };
    case "week": {
      // Weeks run Monday to Sunday.
      const first = addDays(reference, -((weekday(reference) + 6) % 7));
      return { first, last: addDays(first, 6) };
    }
    case "month":
      return {
        first: { year: reference.year, month: reference.month, day: 1 },
        last: {
          year: reference.year,
          month: reference.month,
          day: daysInMonth(reference.year, reference.month),
        },
      };
    case "year":
      return {
        first: { year: reference.year, month: 1, day: 1 },
        last: { year: reference.year, month: 12, day: 31 },
      };
  }
}

function shiftUnit(unit: Unit, reference: CivilDate, count: number): CivilDate {
  switch (unit) {
    case "day":
      return addDays(reference, count);
    case "week":
      return addDays(reference, 7 * count);
    case "month":
      return addMonths(reference, count);
    case "year":
      return addMonths(reference, 12 * count);
  }
}

function singleDay(date: CivilDate): DayRange {
  return { first: date, last: date };
}

function checkedYear(year: number): number {
  if (year < MIN_YEAR || year > MAX_YEAR) {
    throw new PhraseRefusal("out_of_range");
  }
  return year;
}

function checkedDay(year: number, month: number, day: number): CivilDate {
  if (!isValidCivil(year, month, day)) throw new PhraseRefusal("invalid_date");
  return { year: checkedYear(year), month, day };
}

function wholeMonth(year: number, month: number): DayRange {
  return unitRange("month", { year: checkedYear(year), month, day: 1 });
}

const MONTHS: Readonly<Record<string, number>> = Object.freeze({
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
});
const MONTH = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");

const WEEKDAYS: Readonly<Record<string, number>> = Object.freeze({
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tues: 2,
  tue: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thurs: 4,
  thur: 4,
  thu: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
});
const WEEKDAY = Object.keys(WEEKDAYS)
  .sort((a, b) => b.length - a.length)
  .join("|");

const NUMBER_WORDS: Readonly<Record<string, number>> = Object.freeze({
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
});
const COUNT = `\\d{1,5}|${Object.keys(NUMBER_WORDS).join("|")}`;

function countOf(token: string): number {
  return NUMBER_WORDS[token] ?? Number(token);
}

function checkedCount(unit: Unit, count: number): number {
  if (count < 1 || count > MAX_ROLLING[unit]) {
    throw new PhraseRefusal("out_of_range");
  }
  return count;
}

/** Latest occurrence of a month and day up to and including today. */
function latestMonthDay(
  month: number,
  day: number,
  today: CivilDate,
): CivilDate {
  for (let year = today.year; year >= today.year - 8; year -= 1) {
    if (!isValidCivil(year, month, day)) continue;
    const candidate = { year, month, day };
    if (dayNumber(candidate) <= dayNumber(today)) return candidate;
  }
  throw new PhraseRefusal("invalid_date");
}

/** The year a month name refers to: bare is the latest up to and including the current month. */
function monthYear(
  month: number,
  modifier: string | undefined,
  today: CivilDate,
): number {
  switch (modifier) {
    case "this":
      return today.year;
    case "last":
      return month < today.month ? today.year : today.year - 1;
    case "next":
      return month > today.month ? today.year : today.year + 1;
    default:
      return month <= today.month ? today.year : today.year - 1;
  }
}

/** A month name and day, with or without a year. */
function monthDay(
  month: number,
  day: number,
  year: string | undefined,
  today: CivilDate,
) {
  if (year !== undefined) {
    return singleDay(checkedDay(Number(year), month, day));
  }
  if (day < 1 || day > 31) throw new PhraseRefusal("invalid_date");
  return singleDay(latestMonthDay(month, day, today));
}

const LEADING_NOISE = /^(?:in|on|during|over|within|for|throughout)\s+/u;
const UNIT_RELATIVE =
  /^(this|current|last|previous|prior|next|past)\s+(day|week|month|year)$/u;
const ROLLING = new RegExp(
  `^(?:last|past|previous|prior)\\s+(${COUNT})\\s+(day|week|month|year)s?$`,
  "u",
);
const AGO = new RegExp(`^(${COUNT})\\s+(day|week|month|year)s?\\s+ago$`, "u");
const WEEKDAY_NAME = new RegExp(`^(?:(last|next)\\s+)?(${WEEKDAY})$`, "u");
const MONTH_NAME = new RegExp(
  `^(?:(this|last|next)\\s+)?(${MONTH})(?:\\s+(?:of\\s+)?(\\d{4}))?$`,
  "u",
);
const MONTH_FIRST = new RegExp(
  `^(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+(\\d{4}))?$`,
  "u",
);
const DAY_FIRST = new RegExp(
  `^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH})(?:\\s+(\\d{4}))?$`,
  "u",
);

/** One span of whole days, or `null` when the text is not a span this grammar knows. */
function parseSpan(raw: string, today: CivilDate): DayRange | null {
  const s = raw.replace(LEADING_NOISE, "").replace(/^the\s+/u, "");

  switch (s) {
    case "today":
      return singleDay(today);
    case "yesterday":
      return singleDay(addDays(today, -1));
    case "tomorrow":
      return singleDay(addDays(today, 1));
    case "day before yesterday":
      return singleDay(addDays(today, -2));
    case "day after tomorrow":
      return singleDay(addDays(today, 2));
  }

  let m = UNIT_RELATIVE.exec(s);
  if (m !== null) {
    const unit = m[2] as Unit;
    switch (m[1]) {
      case "this":
      case "current":
        return unitRange(unit, today);
      case "next":
        return unitRange(unit, shiftUnit(unit, today, 1));
      case "past":
        return { first: shiftUnit(unit, today, -1), last: today };
      default:
        return unitRange(unit, shiftUnit(unit, today, -1));
    }
  }

  m = ROLLING.exec(s);
  if (m !== null) {
    const unit = m[2] as Unit;
    return {
      first: shiftUnit(
        unit,
        today,
        -checkedCount(unit, countOf(m[1] as string)),
      ),
      last: today,
    };
  }

  m = AGO.exec(s);
  if (m !== null) {
    const unit = m[2] as Unit;
    const range = unitRange(
      unit,
      shiftUnit(unit, today, -checkedCount(unit, countOf(m[1] as string))),
    );
    return unit === "day" ? singleDay(range.first) : range;
  }

  m = WEEKDAY_NAME.exec(s);
  if (m !== null) {
    const target = WEEKDAYS[m[2] as string] as number;
    const current = weekday(today);
    if (m[1] === "next") {
      return singleDay(addDays(today, ((target - current + 6) % 7) + 1));
    }
    if (m[1] === "last") {
      return singleDay(addDays(today, -(((current - target + 6) % 7) + 1)));
    }
    return singleDay(addDays(today, -((current - target + 7) % 7)));
  }

  m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(s);
  if (m !== null) {
    return singleDay(checkedDay(Number(m[1]), Number(m[2]), Number(m[3])));
  }

  m = /^(\d{4})-(\d{2})$/u.exec(s);
  if (m !== null) {
    if (Number(m[2]) < 1 || Number(m[2]) > 12) {
      throw new PhraseRefusal("invalid_date");
    }
    return wholeMonth(Number(m[1]), Number(m[2]));
  }

  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(s);
  if (m !== null) {
    return singleDay(checkedDay(Number(m[3]), Number(m[1]), Number(m[2])));
  }

  m = /^(\d{4})$/u.exec(s);
  if (m !== null) {
    return unitRange("year", {
      year: checkedYear(Number(m[1])),
      month: 1,
      day: 1,
    });
  }

  m = MONTH_NAME.exec(s);
  if (m !== null) {
    const month = MONTHS[m[2] as string] as number;
    if (m[3] === undefined) {
      return wholeMonth(monthYear(month, m[1], today), month);
    }
    // "last September 2025" says the year twice; refuse rather than pick one.
    return m[1] === undefined ? wholeMonth(Number(m[3]), month) : null;
  }

  m = MONTH_FIRST.exec(s);
  if (m !== null) {
    return monthDay(
      MONTHS[m[1] as string] as number,
      Number(m[2]),
      m[3],
      today,
    );
  }

  m = DAY_FIRST.exec(s);
  if (m !== null) {
    return monthDay(
      MONTHS[m[2] as string] as number,
      Number(m[1]),
      m[3],
      today,
    );
  }

  return null;
}

// ---------------------------------------------------------------------------------------------
// Edges and the phrase grammar
// ---------------------------------------------------------------------------------------------

/** One end of a result: a whole local day, or an exact UTC instant. */
type Edge =
  | { readonly kind: "day"; readonly day: CivilDate }
  | { readonly kind: "instant"; readonly ms: number };

interface Resolver {
  readonly zone: Zone;
  readonly today: CivilDate;
  readonly anchors: ResolveTimePhraseOptions["anchors"];
}

function normalise(phrase: string): string {
  return phrase
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’']/gu, "")
    .replace(/[,.;!?]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function anchorKey(name: string): string {
  return normalise(name).replace(/^(?:the|my|our)\s+/u, "");
}

const HAS_OFFSET = /(?:z|[+-]\d{2}:?\d{2})$/iu;

function anchorMs(
  anchors: ResolveTimePhraseOptions["anchors"],
  name: string,
): number | null {
  if (anchors === undefined) return null;
  const wanted = anchorKey(name);
  for (const [key, value] of Object.entries(anchors)) {
    if (anchorKey(key) !== wanted) continue;
    if (typeof value === "string" && !HAS_OFFSET.test(value)) continue;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    const year = new Date(ms).getUTCFullYear();
    if (year >= MIN_YEAR && year <= MAX_YEAR) return ms;
  }
  return null;
}

/** `since X` starts at X, `after X` just past it. A span gives whole days, an anchor its moment. */
function lowerEdge(
  keyword: "since" | "after",
  text: string,
  r: Resolver,
): Edge {
  const span = parseSpan(text, r.today);
  if (span !== null) {
    return {
      kind: "day",
      day: keyword === "after" ? addDays(span.last, 1) : span.first,
    };
  }
  const ms = anchorMs(r.anchors, text);
  if (ms === null) throw new PhraseRefusal("unknown_anchor");
  return { kind: "instant", ms: keyword === "after" ? ms + 1 : ms };
}

/** `before X` stops short of X, `until|through X` includes all of X. The instant is exclusive. */
function upperEdge(
  keyword: "before" | "until",
  text: string,
  r: Resolver,
): Edge {
  const span = parseSpan(text, r.today);
  if (span !== null) {
    return {
      kind: "day",
      day: keyword === "before" ? addDays(span.first, -1) : span.last,
    };
  }
  const ms = anchorMs(r.anchors, text);
  if (ms === null) throw new PhraseRefusal("unknown_anchor");
  return { kind: "instant", ms: keyword === "before" ? ms : ms + 1 };
}

function edgeYear(edge: Edge): number {
  return edge.kind === "day"
    ? edge.day.year
    : new Date(edge.ms).getUTCFullYear();
}

/** Inclusive start instant of a lower edge. */
function startMsOf(edge: Edge, zone: Zone): number {
  return edge.kind === "day" ? localMidnightMs(zone, edge.day) : edge.ms;
}

/** Exclusive end instant of an upper edge: the midnight after its last day. */
function endMsOf(edge: Edge, zone: Zone): number {
  return edge.kind === "day"
    ? localMidnightMs(zone, addDays(edge.day, 1))
    : edge.ms;
}

function lowerText(edge: Edge): string {
  return edge.kind === "instant"
    ? new Date(edge.ms).toISOString()
    : `${WEEKDAY_NAMES[weekday(edge.day)]} ${formatCivil(edge.day)}`;
}

function upperText(edge: Edge): string {
  return edge.kind === "instant"
    ? new Date(edge.ms - 1).toISOString()
    : `${WEEKDAY_NAMES[weekday(edge.day)]} ${formatCivil(edge.day)}`;
}

function build(
  lower: Edge | null,
  upper: Edge | null,
  r: Resolver,
): TimePhraseRange {
  for (const edge of [lower, upper]) {
    if (
      edge !== null && (edgeYear(edge) < MIN_YEAR || edgeYear(edge) > MAX_YEAR)
    ) {
      throw new PhraseRefusal("out_of_range");
    }
  }
  const startMs = lower === null ? null : startMsOf(lower, r.zone);
  const endMs = upper === null ? null : endMsOf(upper, r.zone);
  if (startMs !== null && endMs !== null && startMs >= endMs) {
    throw new PhraseRefusal("inverted_range");
  }

  let description = "all time";
  if (lower !== null && upper !== null) {
    description = lower.kind === "day" && upper.kind === "day" &&
        dayNumber(lower.day) === dayNumber(upper.day)
      ? lowerText(lower)
      : `${lowerText(lower)} through ${upperText(upper)}`;
  } else if (lower !== null) description = `since ${lowerText(lower)}`;
  else if (upper !== null) description = `through ${upperText(upper)}`;

  return {
    startDate: lower === null
      ? null
      : lower.kind === "day"
      ? formatCivil(lower.day)
      : new Date(lower.ms).toISOString(),
    endDate: upper === null
      ? null
      : upper.kind === "day"
      ? formatCivil(upper.day)
      : new Date(upper.ms - 1).toISOString(),
    startInstant: startMs === null ? null : new Date(startMs).toISOString(),
    endInstant: endMs === null ? null : new Date(endMs).toISOString(),
    today: formatCivil(r.today),
    timeZone: r.zone.id,
    description: `${description} (${r.zone.id})`,
  };
}

function resolveNormalised(s: string, r: Resolver): TimePhraseRange {
  let m = /^between\s+(.+?)\s+and\s+(.+)$/u.exec(s) ??
    /^from\s+(.+?)\s+(?:to|until|till|through)\s+(.+)$/u.exec(s);
  if (m !== null) {
    return build(
      lowerEdge("since", m[1] as string, r),
      upperEdge("until", m[2] as string, r),
      r,
    );
  }

  m = /^(since|from|after|before|until|till|through|up to)\s+(.+)$/u.exec(s);
  if (m !== null) {
    const rest = m[2] as string;
    switch (m[1]) {
      case "before":
        return build(null, upperEdge("before", rest, r), r);
      case "until":
      case "till":
      case "through":
      case "up to":
        return build(null, upperEdge("until", rest, r), r);
      case "after":
        return build(lowerEdge("after", rest, r), null, r);
      default:
        return build(lowerEdge("since", rest, r), null, r);
    }
  }

  const span = parseSpan(s, r.today);
  if (span === null) throw new PhraseRefusal("unrecognized");
  return build({ kind: "day", day: span.first }, {
    kind: "day",
    day: span.last,
  }, r);
}

/**
 * Resolve one time phrase to a range in `options.timeZone`. Bad text never throws: a phrase the
 * grammar does not cover comes back as `{ ok: false, reason }`. `nowMs` must be a finite epoch
 * time and `timeZone` a real IANA zone; either one wrong is the caller's bug and throws a
 * `RangeError` (`TIME_PHRASE_NOW_INVALID` or `TIME_PHRASE_ZONE_INVALID`).
 */
export function resolveTimePhrase(
  phrase: string,
  options: ResolveTimePhraseOptions,
): TimePhraseResult {
  if (!Number.isFinite(options.nowMs)) {
    throw new RangeError("TIME_PHRASE_NOW_INVALID");
  }
  const zone = zoneFor(options.timeZone);
  const today = civilDateOf(options.nowMs, options.timeZone);
  const refuse = (reason: TimePhraseRefusal): TimePhraseResult => ({
    ok: false,
    reason,
    today: formatCivil(today),
  });
  if (phrase.length > MAX_PHRASE_LENGTH) return refuse("too_long");
  const s = normalise(phrase);
  if (s === "") return refuse("empty");
  try {
    return {
      ok: true,
      range: resolveNormalised(s, { zone, today, anchors: options.anchors }),
    };
  } catch (error) {
    if (error instanceof PhraseRefusal) return refuse(error.reason);
    throw error;
  }
}
