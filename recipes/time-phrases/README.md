# Time Phrase Resolver

> Turn "last Tuesday", "last week" or "since September" into an exact date range, in the time zone you choose.

## What It Does

`time-phrases.ts` is one plain TypeScript file with no dependencies. It reads a short time phrase and returns the first and last day, plus the exact start and end instants, so a search for "what did I capture last week?" can filter `thoughts` without a model call. You pass the current time and an IANA time zone in, so the same phrase, instant and zone always give the same answer. It never reads the clock and never guesses: a phrase it does not understand comes back with a reason.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md))
- [Deno](https://deno.com) 2 or newer (`deno --version`)
- Nothing else: time zone math uses the built-in `Intl` API

## Steps

1. Copy `time-phrases.ts` into the folder of the Edge Function or script that will use it. Keep it as one file; it has no imports. The header comment carries the version (`TIME_PHRASES_VERSION`).
2. Import it and call `resolveTimePhrase` with the phrase, the current time in epoch milliseconds, and your time zone:

   ```ts
   import { resolveTimePhrase } from "./time-phrases.ts";

   const result = resolveTimePhrase("last week", {
     nowMs: Date.now(), // pass the clock in; the library never reads it
     timeZone: "America/New_York", // required IANA zone
   });

   if (result.ok) {
     const { startDate, endDate, startInstant, endInstant } = result.range;
     // Date-only filter:   startDate .. endDate (both inclusive)
     // Timestamp filter:   startInstant <= created_at < endInstant
   } else {
     console.log(result.reason); // "unrecognized", "invalid_date", ...
   }
   ```

3. Use the range in your query. For a `created_at` timestamp column, `created_at >= startInstant AND created_at < endInstant` is exact on every day, including clock-change days. A bound that is `null` is open.
4. Run the tests: `deno test recipes/time-phrases/`. They run the same suites in `America/New_York` and `Australia/Sydney` (opposite hemispheres, opposite clock-change dates), plus `Asia/Kolkata` (no clock changes, a half-hour offset) and a zone that changes its clocks at midnight.

### API

| Export | Purpose |
| ------ | ------- |
| `resolveTimePhrase(phrase, { nowMs, timeZone, anchors? })` | Returns `{ ok: true, range }` or `{ ok: false, reason, today }`. |
| `civilDateOf(ms, timeZone)` | The local calendar day (`{ year, month, day }`) an instant falls on. |
| `dayBounds("YYYY-MM-DD", timeZone)` | `{ startMs, endMs }` for one local day, or `null` if the text is not a real date. |
| `isValidTimeZone(timeZone)` | `true` when the runtime knows the zone. |
| `TIME_PHRASES_VERSION`, `TIME_PHRASE_REFUSALS` | Version string and the list of refusal reasons. |

A resolved range looks like this (for "last week" with a Monday `nowMs` in `America/New_York`):

```json
{
  "startDate": "2026-09-28",
  "endDate": "2026-10-04",
  "startInstant": "2026-09-28T04:00:00.000Z",
  "endInstant": "2026-10-05T04:00:00.000Z",
  "today": "2026-10-05",
  "timeZone": "America/New_York",
  "description": "Mon 2026-09-28 through Sun 2026-10-04 (America/New_York)"
}
```

- `startDate` and `endDate` are inclusive local days (`YYYY-MM-DD`), or UTC instants when an anchor names an exact moment.
- `startInstant` is inclusive and `endInstant` is exclusive, both UTC. A clock-change day is 23 or 25 hours long, and the instants account for it.
- Any bound can be `null` (open), for example "since last week".

### Phrases it understands

Case, commas and full stops are ignored.

- Days: `today`, `yesterday`, `tomorrow`, `day before yesterday`, `day after tomorrow`
- Units: `this | last | next week | month | year` (weeks run Monday to Sunday), `past week`, `last 3 days`, `2 weeks ago`
- Weekdays: `friday`, `last friday`, `next friday` (a bare weekday is the latest one up to today)
- Months and dates: `September`, `last october`, `September 2025`, `March 8`, `8 march 2024`, `2026-03-08`, `2026-02`, `3/8/2026`, `2025`
- Bounds: `since`, `from`, `after`, `before`, `until`, `till`, `through`, `up to`, `between A and B`, `from A to B`
- Anchors: pass `anchors: { launch: "2026-10-04T22:30:00-04:00" }` and `since the launch` starts at that exact moment. An anchor with no UTC offset is ignored.

### Notes for Edge Functions

- The zone is a parameter on purpose. Read it from the user's profile or a setting, not from the host, because an Edge Function runs in UTC.
- A bad zone or a non-finite `nowMs` throws a `RangeError` (`TIME_PHRASE_ZONE_INVALID`, `TIME_PHRASE_NOW_INVALID`). A bad phrase never throws.
- If you vendor the file into a function folder, keep the header comment so the version stays visible.

## Expected Outcome

`deno test recipes/time-phrases/` reports every test passing (59 tests, 156 steps) with no network access beyond fetching `@std/assert` once. Calling the example above prints a range whose `startInstant` and `endInstant` are exactly seven days apart, or 167 or 169 hours when a clock change falls inside the week.

## Troubleshooting

**Issue: `TIME_PHRASE_ZONE_INVALID` is thrown**
Solution: pass a real IANA name such as `Europe/London` or `Asia/Tokyo`. Abbreviations like `EST` are not zones. Check with `isValidTimeZone("...")` first.

**Issue: "last week" is off by a day or a week**
Solution: check `result.range.today`. It shows which local day `nowMs` fell on in your zone. Weeks run Monday to Sunday, so "last week" is the full Monday-to-Sunday week before the current one.

**Issue: a phrase comes back `unrecognized`**
Solution: the resolver refuses rather than guesses. Phrases such as "last weekend" or "next 3 days" are not in the grammar. Rephrase ("last saturday", "last 3 days") or add the pattern to `parseSpan`.

**Issue: `since the launch` returns `unknown_anchor`**
Solution: pass the moment in `anchors`, as an ISO string with an explicit offset (`Z` or `+02:00`) or as epoch milliseconds. A time with no offset is ignored on purpose, because its meaning would depend on the host.

**Issue: `deno test` cannot fetch `@std/assert`**
Solution: the first run downloads it from jsr.io. Run once with network access; later runs use the cache. Do not commit a `deno.lock`.
