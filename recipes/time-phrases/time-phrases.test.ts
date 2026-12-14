// Tests for time-phrases.ts. Run: deno test recipes/time-phrases/
// Every suite runs once per zone in ZONES; a zone adds its own clock-change dates below.
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import {
  civilDateOf,
  dayBounds,
  isValidTimeZone,
  resolveTimePhrase,
  type ResolveTimePhraseOptions,
  TIME_PHRASES_VERSION,
  type TimePhraseRange,
  type TimePhraseRefusal,
} from "./time-phrases.ts";

const HOUR = 3_600_000;

interface ClockChange {
  /** The local day that is not 24 hours long. */
  day: string;
  /** Its length: 23 (clocks forward) or 25 (clocks back). */
  hours: number;
  /** Day before and day after, and the instants the changed day starts and ends. */
  prevDay: string;
  nextDay: string;
  startZ: string;
  endZ: string;
  /** Noon local on the Saturday before, the Monday after and the Wednesday after. */
  saturdayNow: string;
  mondayNow: string;
  wednesdayNow: string;
  /** "last week" from the Wednesday: its first day and the instant it starts. */
  weekFirstDay: string;
  weekStartZ: string;
  /** "this month" from the Wednesday: month start and exclusive end instants. */
  monthStartZ: string;
  monthEndZ: string;
  /** Instants inside the changed day that must still resolve to that day. */
  insideNows: string[];
}

interface ZoneCase {
  zone: string;
  /** Monday October 5 2026, local noon. */
  mondayNow: string;
  /** Eastern-style fixtures for "last week" instants from that Monday. */
  lastWeekStartZ: string;
  lastWeekEndZ: string;
  lastYearStartZ: string;
  lastYearEndZ: string;
  changes: ClockChange[];
}

const ZONES: ZoneCase[] = [
  {
    // United States calendar: clocks forward on the second Sunday of March, back on the first of November.
    zone: "America/New_York",
    mondayNow: "2026-10-05T16:00:00Z",
    lastWeekStartZ: "2026-09-28T04:00:00.000Z",
    lastWeekEndZ: "2026-10-05T04:00:00.000Z",
    lastYearStartZ: "2025-01-01T05:00:00.000Z",
    lastYearEndZ: "2026-01-01T05:00:00.000Z",
    changes: [
      {
        day: "2026-11-01",
        hours: 25,
        prevDay: "2026-10-31",
        nextDay: "2026-11-02",
        startZ: "2026-11-01T04:00:00.000Z",
        endZ: "2026-11-02T05:00:00.000Z",
        saturdayNow: "2026-10-31T16:00:00Z",
        mondayNow: "2026-11-02T17:00:00Z",
        wednesdayNow: "2026-11-04T17:00:00Z",
        weekFirstDay: "2026-10-26",
        weekStartZ: "2026-10-26T04:00:00.000Z",
        monthStartZ: "2026-11-01T04:00:00.000Z",
        monthEndZ: "2026-12-01T05:00:00.000Z",
        // 1:30 AM twice: once on EDT, once on EST.
        insideNows: ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"],
      },
      {
        day: "2026-03-08",
        hours: 23,
        prevDay: "2026-03-07",
        nextDay: "2026-03-09",
        startZ: "2026-03-08T05:00:00.000Z",
        endZ: "2026-03-09T04:00:00.000Z",
        saturdayNow: "2026-03-07T17:00:00Z",
        mondayNow: "2026-03-09T16:00:00Z",
        wednesdayNow: "2026-03-11T16:00:00Z",
        weekFirstDay: "2026-03-02",
        weekStartZ: "2026-03-02T05:00:00.000Z",
        monthStartZ: "2026-03-01T05:00:00.000Z",
        monthEndZ: "2026-04-01T04:00:00.000Z",
        // 1:59:59 AM EST and 3:00 AM EDT, either side of the skipped hour.
        insideNows: ["2026-03-08T06:59:59Z", "2026-03-08T07:00:00Z"],
      },
    ],
  },
  {
    // Southern hemisphere, opposite season: clocks back on the first Sunday of April, forward in October.
    zone: "Australia/Sydney",
    mondayNow: "2026-10-05T01:00:00Z",
    lastWeekStartZ: "2026-09-27T14:00:00.000Z",
    lastWeekEndZ: "2026-10-04T13:00:00.000Z",
    lastYearStartZ: "2024-12-31T13:00:00.000Z",
    lastYearEndZ: "2025-12-31T13:00:00.000Z",
    changes: [
      {
        day: "2026-04-05",
        hours: 25,
        prevDay: "2026-04-04",
        nextDay: "2026-04-06",
        startZ: "2026-04-04T13:00:00.000Z",
        endZ: "2026-04-05T14:00:00.000Z",
        saturdayNow: "2026-04-04T01:00:00Z",
        mondayNow: "2026-04-06T02:00:00Z",
        wednesdayNow: "2026-04-08T02:00:00Z",
        weekFirstDay: "2026-03-30",
        weekStartZ: "2026-03-29T13:00:00.000Z",
        monthStartZ: "2026-03-31T13:00:00.000Z",
        monthEndZ: "2026-04-30T14:00:00.000Z",
        // 2:30 AM twice: once on AEDT, once on AEST.
        insideNows: ["2026-04-04T15:30:00Z", "2026-04-04T16:30:00Z"],
      },
      {
        day: "2026-10-04",
        hours: 23,
        prevDay: "2026-10-03",
        nextDay: "2026-10-05",
        startZ: "2026-10-03T14:00:00.000Z",
        endZ: "2026-10-04T13:00:00.000Z",
        saturdayNow: "2026-10-03T02:00:00Z",
        mondayNow: "2026-10-05T01:00:00Z",
        wednesdayNow: "2026-10-07T01:00:00Z",
        weekFirstDay: "2026-09-28",
        weekStartZ: "2026-09-27T14:00:00.000Z",
        monthStartZ: "2026-09-30T14:00:00.000Z",
        monthEndZ: "2026-10-31T13:00:00.000Z",
        // 1:59:59 AM AEST and 3:00 AM AEDT, either side of the skipped hour.
        insideNows: ["2026-10-03T15:59:59Z", "2026-10-03T16:00:00Z"],
      },
    ],
  },
];

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function resolver(zone: string) {
  const resolve = (
    phrase: string,
    now: string,
    anchors?: ResolveTimePhraseOptions["anchors"],
  ): TimePhraseRange => {
    const result = resolveTimePhrase(phrase, {
      nowMs: Date.parse(now),
      timeZone: zone,
      ...(anchors === undefined ? {} : { anchors }),
    });
    if (!result.ok) throw new Error(`"${phrase}" refused: ${result.reason}`);
    return result.range;
  };
  const refusal = (
    phrase: string,
    now: string,
    anchors?: ResolveTimePhraseOptions["anchors"],
  ): TimePhraseRefusal => {
    const result = resolveTimePhrase(phrase, {
      nowMs: Date.parse(now),
      timeZone: zone,
      ...(anchors === undefined ? {} : { anchors }),
    });
    if (result.ok) throw new Error(`"${phrase}" resolved`);
    return result.reason;
  };
  return { resolve, refusal };
}

function days(range: TimePhraseRange): [string | null, string | null] {
  return [range.startDate, range.endDate];
}

function hoursBetween(range: TimePhraseRange): number {
  if (range.startInstant === null || range.endInstant === null) {
    throw new Error("open range");
  }
  return (Date.parse(range.endInstant) - Date.parse(range.startInstant)) / HOUR;
}

async function eachCase<T extends unknown[]>(
  t: Deno.TestContext,
  cases: T[],
  name: (c: T) => string,
  body: (c: T) => void,
) {
  for (const c of cases) await t.step(name(c), () => body(c));
}

// ---------------------------------------------------------------------------------------------
// Suites, once per zone
// ---------------------------------------------------------------------------------------------

for (const zc of ZONES) {
  const { resolve, refusal } = resolver(zc.zone);
  const MONDAY = zc.mondayNow;

  Deno.test(`${zc.zone}: phrases on an ordinary Monday`, async (t) => {
    await eachCase(
      t,
      [
        ["today", "2026-10-05", "2026-10-05"],
        ["yesterday", "2026-10-04", "2026-10-04"],
        ["tomorrow", "2026-10-06", "2026-10-06"],
        ["the day before yesterday", "2026-10-03", "2026-10-03"],
        ["day after tomorrow", "2026-10-07", "2026-10-07"],
        ["this week", "2026-10-05", "2026-10-11"],
        ["last week", "2026-09-28", "2026-10-04"],
        ["next week", "2026-10-12", "2026-10-18"],
        ["this month", "2026-10-01", "2026-10-31"],
        ["last month", "2026-09-01", "2026-09-30"],
        ["next month", "2026-11-01", "2026-11-30"],
        ["this year", "2026-01-01", "2026-12-31"],
        ["last year", "2025-01-01", "2025-12-31"],
        ["past week", "2026-09-28", "2026-10-05"],
        ["past month", "2026-09-05", "2026-10-05"],
        ["last 7 days", "2026-09-28", "2026-10-05"],
        ["in the last 3 days", "2026-10-02", "2026-10-05"],
        ["last two weeks", "2026-09-21", "2026-10-05"],
        ["last 3 months", "2026-07-05", "2026-10-05"],
        ["last 1 year", "2025-10-05", "2026-10-05"],
        ["3 days ago", "2026-10-02", "2026-10-02"],
        ["a day ago", "2026-10-04", "2026-10-04"],
        ["2 weeks ago", "2026-09-21", "2026-09-27"],
        ["a month ago", "2026-09-01", "2026-09-30"],
        ["a year ago", "2025-01-01", "2025-12-31"],
        // weekdays
        ["monday", "2026-10-05", "2026-10-05"],
        ["last monday", "2026-09-28", "2026-09-28"],
        ["next monday", "2026-10-12", "2026-10-12"],
        ["friday", "2026-10-02", "2026-10-02"],
        ["on Friday", "2026-10-02", "2026-10-02"],
        ["last friday", "2026-10-02", "2026-10-02"],
        ["next friday", "2026-10-09", "2026-10-09"],
        ["tues", "2026-09-29", "2026-09-29"],
        ["sunday", "2026-10-04", "2026-10-04"],
        // months and years
        ["in September", "2026-09-01", "2026-09-30"],
        ["september", "2026-09-01", "2026-09-30"],
        ["Sept", "2026-09-01", "2026-09-30"],
        ["october", "2026-10-01", "2026-10-31"],
        ["november", "2025-11-01", "2025-11-30"],
        ["last october", "2025-10-01", "2025-10-31"],
        ["last september", "2026-09-01", "2026-09-30"],
        ["this november", "2026-11-01", "2026-11-30"],
        ["next october", "2027-10-01", "2027-10-31"],
        ["next november", "2026-11-01", "2026-11-30"],
        ["september 2025", "2025-09-01", "2025-09-30"],
        ["September of 2025", "2025-09-01", "2025-09-30"],
        ["feb 2024", "2024-02-01", "2024-02-29"],
        ["2026-02", "2026-02-01", "2026-02-28"],
        ["in 2025", "2025-01-01", "2025-12-31"],
        ["2024", "2024-01-01", "2024-12-31"],
        // single dates
        ["2026-03-08", "2026-03-08", "2026-03-08"],
        ["March 8", "2026-03-08", "2026-03-08"],
        ["march 8th, 2025", "2025-03-08", "2025-03-08"],
        ["8 march", "2026-03-08", "2026-03-08"],
        ["the 8th of March 2024", "2024-03-08", "2024-03-08"],
        ["oct 5", "2026-10-05", "2026-10-05"],
        ["oct 6", "2025-10-06", "2025-10-06"],
        ["december 25", "2025-12-25", "2025-12-25"],
        ["feb 29", "2024-02-29", "2024-02-29"],
        ["3/8/2026", "2026-03-08", "2026-03-08"],
      ] as [string, string, string][],
      ([phrase]) => phrase,
      ([phrase, start, end]) => {
        assertEquals(days(resolve(phrase, MONDAY)), [start, end]);
      },
    );
  });

  Deno.test(`${zc.zone}: tolerates case, punctuation and spacing`, () => {
    const expected = days(resolve("last week", MONDAY));
    assertEquals(days(resolve("  Last   WEEK?! ", MONDAY)), expected);
    assertEquals(days(resolve("During last week.", MONDAY)), expected);
  });

  Deno.test(`${zc.zone}: states the local instants for the days it names`, () => {
    assertEquals(resolve("last week", MONDAY), {
      startDate: "2026-09-28",
      endDate: "2026-10-04",
      startInstant: zc.lastWeekStartZ,
      endInstant: zc.lastWeekEndZ,
      today: "2026-10-05",
      timeZone: zc.zone,
      description: `Mon 2026-09-28 through Sun 2026-10-04 (${zc.zone})`,
    });
    const year = resolve("last year", MONDAY);
    assertEquals(year.startInstant, zc.lastYearStartZ);
    assertEquals(year.endInstant, zc.lastYearEndZ);
  });

  Deno.test(`${zc.zone}: describes a single day once`, () => {
    assertEquals(
      resolve("yesterday", MONDAY).description,
      `Sun 2026-10-04 (${zc.zone})`,
    );
  });

  Deno.test(`${zc.zone}: open and closed bounds`, () => {
    const since = resolve("since last week", MONDAY);
    assertEquals(
      [since.startDate, since.endDate, since.startInstant, since.endInstant],
      ["2026-09-28", null, zc.lastWeekStartZ, null],
    );
    assertEquals(days(resolve("from september", MONDAY)), ["2026-09-01", null]);
    assertEquals(days(resolve("since 2026-03-08", MONDAY)), [
      "2026-03-08",
      null,
    ]);
    assertEquals(days(resolve("after last week", MONDAY)), [
      "2026-10-05",
      null,
    ]);
    assertEquals(days(resolve("after september", MONDAY)), [
      "2026-10-01",
      null,
    ]);

    const before = resolve("before last week", MONDAY);
    assertEquals(
      [
        before.startDate,
        before.endDate,
        before.startInstant,
        before.endInstant,
      ],
      [null, "2026-09-27", null, zc.lastWeekStartZ],
    );
    assertEquals(days(resolve("until yesterday", MONDAY)), [
      null,
      "2026-10-04",
    ]);
    assertEquals(days(resolve("till september", MONDAY)), [null, "2026-09-30"]);
    assertEquals(days(resolve("through last week", MONDAY)), [
      null,
      "2026-10-04",
    ]);
    assertEquals(days(resolve("up to march", MONDAY)), [null, "2026-03-31"]);
  });

  Deno.test(`${zc.zone}: joins two spans with between and from`, () => {
    assertEquals(days(resolve("between march and may", MONDAY)), [
      "2026-03-01",
      "2026-05-31",
    ]);
    assertEquals(days(resolve("from 2026-03-08 to 2026-03-10", MONDAY)), [
      "2026-03-08",
      "2026-03-10",
    ]);
    assertEquals(days(resolve("from last monday through friday", MONDAY)), [
      "2026-09-28",
      "2026-10-02",
    ]);
    assertEquals(
      refusal("between today and yesterday", MONDAY),
      "inverted_range",
    );
    assertEquals(refusal("from may to march", MONDAY), "inverted_range");
  });

  Deno.test(`${zc.zone}: anchors`, () => {
    // 2026-10-04T22:30:00-04:00 is 2026-10-05T02:30:00Z, whatever zone the phrase is read in.
    const anchors = {
      launch: "2026-10-04T22:30:00-04:00",
      "Release Day": Date.parse("2026-09-30T13:00:00Z"),
    };
    const since = resolve("since the launch", MONDAY, anchors);
    assertEquals(
      [since.startDate, since.endDate, since.startInstant, since.endInstant],
      ["2026-10-05T02:30:00.000Z", null, "2026-10-05T02:30:00.000Z", null],
    );
    assertEquals(
      resolve("since my RELEASE day", MONDAY, anchors).startDate,
      "2026-09-30T13:00:00.000Z",
    );

    const before = resolve("before the launch", MONDAY, anchors);
    assertEquals(before.endInstant, "2026-10-05T02:30:00.000Z");
    assertEquals(before.endDate, "2026-10-05T02:29:59.999Z");
    const until = resolve("until the launch", MONDAY, anchors);
    assertEquals(until.endDate, "2026-10-05T02:30:00.000Z");
    assertEquals(until.endInstant, "2026-10-05T02:30:00.001Z");

    // Mixed with a day span: "tomorrow" ends at the local midnight after it.
    const mixed = resolve("between the launch and tomorrow", MONDAY, anchors);
    assertEquals(mixed.startDate, "2026-10-05T02:30:00.000Z");
    assertEquals(mixed.endDate, "2026-10-06");
    const tomorrowEnd = dayBounds("2026-10-06", zc.zone);
    assertEquals(mixed.endInstant, new Date(tomorrowEnd!.endMs).toISOString());

    assertEquals(refusal("since the launch", MONDAY), "unknown_anchor");
    assertEquals(
      refusal("since the standup", MONDAY, anchors),
      "unknown_anchor",
    );
    assertEquals(
      refusal("since the launch", MONDAY, { launch: "2026-10-04T22:30:00" }),
      "unknown_anchor",
    );
    assertEquals(
      refusal("since the launch", MONDAY, { launch: "not a time" }),
      "unknown_anchor",
    );
  });

  Deno.test(`${zc.zone}: refusals`, async (t) => {
    await eachCase(
      t,
      [
        ["", "empty"],
        ["   ?! ", "empty"],
        ["whenever", "unrecognized"],
        ["last weekend", "unrecognized"],
        ["next 3 days", "unrecognized"],
        ["last september 2025", "unrecognized"],
        ["since whenever", "unknown_anchor"],
        ["2026-02-30", "invalid_date"],
        ["2/30/2026", "invalid_date"],
        ["feb 30", "invalid_date"],
        ["march 32", "invalid_date"],
        ["2026-13", "invalid_date"],
        ["1850", "out_of_range"],
        ["march 1850", "out_of_range"],
        ["last 99999 days", "out_of_range"],
        ["last 0 days", "out_of_range"],
        ["200 years ago", "out_of_range"],
        ["x".repeat(201), "too_long"],
      ] as [string, TimePhraseRefusal][],
      ([phrase]) => phrase.slice(0, 30) || "(empty)",
      ([phrase, reason]) => assertEquals(refusal(phrase, MONDAY), reason),
    );
  });

  Deno.test(`${zc.zone}: refusals say what today meant; bad clock throws; answers repeat`, () => {
    assertEquals(
      resolveTimePhrase("whenever", {
        nowMs: Date.parse(MONDAY),
        timeZone: zc.zone,
      }),
      { ok: false, reason: "unrecognized", today: "2026-10-05" },
    );
    assertThrows(
      () =>
        resolveTimePhrase("today", { nowMs: Number.NaN, timeZone: zc.zone }),
      RangeError,
      "TIME_PHRASE_NOW_INVALID",
    );
    const options = { nowMs: Date.parse(MONDAY), timeZone: zc.zone };
    assertEquals(
      resolveTimePhrase("last month", options),
      resolveTimePhrase("last month", options),
    );
  });

  for (const change of zc.changes) {
    const kind = change.hours > 24
      ? "clocks go back, a 25-hour day"
      : "clocks go forward, a 23-hour day";
    const label = `${zc.zone}: ${change.day} (${kind})`;
    const startMs = Date.parse(change.startZ);
    const endMs = Date.parse(change.endZ);

    Deno.test(`${label}: yesterday and the date name the same ${change.hours} hours`, () => {
      const range = resolve("yesterday", change.mondayNow);
      assertEquals(
        [range.startDate, range.endDate, range.startInstant, range.endInstant],
        [change.day, change.day, change.startZ, change.endZ],
      );
      assertEquals(hoursBetween(range), change.hours);
      assertEquals(resolve(change.day, change.mondayNow), range);
      assertEquals(resolve("sunday", change.mondayNow), range);
    });

    Deno.test(`${label}: neighbours stay 24 hours and meet it without a gap`, () => {
      const before = resolve(change.prevDay, change.mondayNow);
      assertEquals(before.endInstant, change.startZ);
      assertEquals(hoursBetween(before), 24);
      const after = resolve(change.nextDay, change.mondayNow);
      assertEquals(after.startInstant, change.endZ);
      assertEquals(hoursBetween(after), 24);
    });

    Deno.test(`${label}: tomorrow from the Saturday before is the odd day`, () => {
      const range = resolve("tomorrow", change.saturdayNow);
      assertEquals(range.startDate, change.day);
      assertEquals(hoursBetween(range), change.hours);
    });

    Deno.test(`${label}: last week and this month straddle the change`, () => {
      const week = resolve("last week", change.wednesdayNow);
      assertEquals(week.startDate, change.weekFirstDay);
      assertEquals(week.endDate, change.day);
      assertEquals(week.startInstant, change.weekStartZ);
      assertEquals(week.endInstant, change.endZ);
      assertEquals(hoursBetween(week), 7 * 24 + (change.hours - 24));
      const month = resolve("this month", change.wednesdayNow);
      assertEquals(month.startInstant, change.monthStartZ);
      assertEquals(month.endInstant, change.monthEndZ);
    });

    Deno.test(`${label}: before, since and after the day use its true edges`, () => {
      assertEquals(
        resolve(`before ${change.day}`, change.mondayNow).endInstant,
        change.startZ,
      );
      assertEquals(
        resolve(`since ${change.day}`, change.mondayNow).startInstant,
        change.startZ,
      );
      assertEquals(
        resolve(`after ${change.day}`, change.mondayNow).startInstant,
        change.endZ,
      );
    });

    Deno.test(`${label}: every instant inside the day is still that day`, () => {
      for (const now of change.insideNows) {
        const range = resolve("today", now);
        assertEquals(
          [range.today, range.startInstant, range.endInstant],
          [change.day, change.startZ, change.endZ],
        );
      }
    });

    Deno.test(`${label}: the local day turns over at the right UTC instants`, () => {
      const at = (ms: number) => {
        const date = civilDateOf(ms, zc.zone);
        return `${date.year}-${String(date.month).padStart(2, "0")}-${
          String(date.day).padStart(2, "0")
        }`;
      };
      assertEquals(at(startMs - 1000), change.prevDay);
      assertEquals(at(startMs), change.day);
      assertEquals(at(endMs - 1000), change.day);
      assertEquals(at(endMs), change.nextDay);
    });

    Deno.test(`${label}: dayBounds gives ${change.hours} hours`, () => {
      const bounds = dayBounds(change.day, zc.zone);
      assertEquals(bounds, { startMs, endMs });
      assertEquals((endMs - startMs) / HOUR, change.hours);
    });
  }

  Deno.test(`${zc.zone}: dayBounds tiles 2026 with no gap or overlap`, () => {
    assertEquals(
      (() => {
        const bounds = dayBounds("2026-10-05", zc.zone)!;
        return (bounds.endMs - bounds.startMs) / HOUR;
      })(),
      24,
    );
    let totalHours = 0;
    let previousEnd: number | null = null;
    for (let day = 0; day < 365; day += 1) {
      const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(
        0,
        10,
      );
      const bounds = dayBounds(date, zc.zone);
      if (bounds === null) throw new Error(date);
      if (previousEnd !== null) assertEquals(bounds.startMs, previousEnd);
      previousEnd = bounds.endMs;
      totalHours += (bounds.endMs - bounds.startMs) / HOUR;
    }
    assertEquals(totalHours, 365 * 24);
  });

  Deno.test(`${zc.zone}: dayBounds refuses text that is not a real date`, () => {
    for (
      const text of [
        "2026-02-30",
        "2026-1-1",
        "tomorrow",
        "1969-12-31",
        "2101-01-01",
        "",
      ]
    ) {
      assertEquals(dayBounds(text, zc.zone), null);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Zone handling and zones with other shapes (run once)
// ---------------------------------------------------------------------------------------------

Deno.test("a time zone is required and an unknown one is rejected with a clear error", () => {
  const nowMs = Date.parse("2026-10-05T16:00:00Z");
  assertThrows(
    () =>
      resolveTimePhrase(
        "today",
        { nowMs } as unknown as ResolveTimePhraseOptions,
      ),
    RangeError,
    "TIME_PHRASE_ZONE_INVALID",
  );
  assertThrows(
    () => resolveTimePhrase("today", { nowMs, timeZone: "" }),
    RangeError,
    "TIME_PHRASE_ZONE_INVALID",
  );
  assertThrows(
    () => resolveTimePhrase("today", { nowMs, timeZone: "Mars/Olympus_Mons" }),
    RangeError,
    'TIME_PHRASE_ZONE_INVALID: "Mars/Olympus_Mons"',
  );
  assertThrows(
    () => civilDateOf(nowMs, "Nowhere"),
    RangeError,
    "TIME_PHRASE_ZONE_INVALID",
  );
  assertThrows(
    () => dayBounds("2026-10-05", "Nowhere"),
    RangeError,
    "TIME_PHRASE_ZONE_INVALID",
  );
  assertEquals(isValidTimeZone("Europe/London"), true);
  assertEquals(isValidTimeZone("Mars/Olympus_Mons"), false);
  assertEquals(isValidTimeZone(""), false);
});

Deno.test("the same instant is a different day in different zones", () => {
  const nowMs = Date.parse("2026-10-05T23:30:00Z");
  const today = (timeZone: string) => {
    const result = resolveTimePhrase("today", { nowMs, timeZone });
    return result.ok ? result.range.startDate : null;
  };
  assertEquals(today("America/New_York"), "2026-10-05");
  assertEquals(today("Australia/Sydney"), "2026-10-06");
  assertEquals(today("Pacific/Kiritimati"), "2026-10-06");
  assertEquals(today("Pacific/Pago_Pago"), "2026-10-05");
});

Deno.test("a zone with no clock changes and a half-hour offset: Asia/Kolkata", () => {
  const options = {
    nowMs: Date.parse("2026-10-05T06:30:00Z"),
    timeZone: "Asia/Kolkata",
  };
  const result = resolveTimePhrase("last week", options);
  if (!result.ok) throw new Error(result.reason);
  assertEquals(result.range.startInstant, "2026-09-27T18:30:00.000Z");
  assertEquals(result.range.endInstant, "2026-10-04T18:30:00.000Z");
  assertEquals(result.range.timeZone, "Asia/Kolkata");
  let hours = 0;
  for (let day = 0; day < 365; day += 1) {
    const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(
      0,
      10,
    );
    const bounds = dayBounds(date, "Asia/Kolkata")!;
    hours += (bounds.endMs - bounds.startMs) / HOUR;
    assertEquals((bounds.endMs - bounds.startMs) / HOUR, 24);
  }
  assertEquals(hours, 365 * 24);
});

Deno.test("a clock change at midnight: the day starts at the first moment that exists", () => {
  // Sao Paulo moved clocks from 00:00 to 01:00 on 2018-11-04, so that day began at 01:00 (03:00Z).
  const bounds = dayBounds("2018-11-04", "America/Sao_Paulo")!;
  assertEquals(
    new Date(bounds.startMs).toISOString(),
    "2018-11-04T03:00:00.000Z",
  );
  assertEquals(
    new Date(bounds.endMs).toISOString(),
    "2018-11-05T02:00:00.000Z",
  );
  assertEquals((bounds.endMs - bounds.startMs) / HOUR, 23);
  const before = dayBounds("2018-11-03", "America/Sao_Paulo")!;
  assertEquals(before.endMs, bounds.startMs);
});

Deno.test("exposes its version", () => {
  assertEquals(TIME_PHRASES_VERSION, "1.0.0");
});
