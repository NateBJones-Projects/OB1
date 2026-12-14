# Correction Ordering

> Put a newer correcting thought ahead of the older thought it corrects, and label the older one.

## What It Does

You save "The renewal is 52 seats." and later "Correction: renewal is 48 seats, ignore the 52." A
search for the renewal can return the old thought first. This library takes the ranked results and
the query, moves the correction ahead of what it corrects, and tells you which thoughts were
corrected and by whom. It is pure: nothing stored changes, nothing is re-scored, and it makes no
network or database calls.

A thought corrects an older one only when all of these hold:

- It is newer (later time, or the same instant and a larger id).
- It carries a cue: the word `correction`, or a retraction such as `scratch that`, `I misspoke`,
  `I was wrong`, `disregard`, `retract`, `ignore the/my/that/what`. "Corrected" and "correcting"
  are not cues.
- It shares enough terms with the query and with the older thought, and states a new figure (dates
  and clock times are not figures) or retracts. A plain acknowledgement ("thanks for the
  correction") corrects nothing.
- It shares an entity with the older thought when both carry entities. When either side has none
  (for example the entity-extraction schema is not installed), it must share one more query term
  instead.
- The origin rule below allows it.

## Prerequisites

- A working Open Brain setup ([guide](../../docs/01-getting-started.md))
- Deno 2+ for the tests; the library itself is one plain TypeScript file with no imports
- Search results that include each thought's id, text and timestamp

## Steps

1. Copy `correction-ordering.ts` next to your Edge Function (for example into `_shared/`) and keep
   the version constant in its header comment.
2. Turn each search result row into a candidate. `candidateFromRow` does it for a row with `id`,
   `content`, `created_at` and optional `source_type` and `entity_ids`:

   ```ts
   import {
     candidateFromRow,
     supersede,
     supersedePage,
   } from "./correction-ordering.ts";

   // Source types that are your own writing. Everything else counts as outside text.
   const OWNER_SOURCES = ["mcp", "capture"];

   const candidates = rows.map((row) => candidateFromRow(row, OWNER_SOURCES));
   const result = supersede(candidates, query);
   const page = supersedePage(result, offset, limit);

   const byId = new Map(rows.map((row) => [row.id, row]));
   const out = page.ids.map((id) => ({
     ...byId.get(id)!,
     corrected_by: page.correctedBy.get(id) ?? null,
   }));
   ```

3. Pass the whole candidate list (not just the visible page) to `supersede`, then page the result
   with `supersedePage`. A corrector deep in the list is pulled forward to sit above what it
   corrects.
4. Run the tests: `deno test` from this folder.

### Telling the library which rows are yours

Text from outside can never correct the owner's own thought. A candidate has an `origin` of
`"owner"`, `"outside"` or `"unknown"`. Only `"owner"` counts as the owner's. A missing or
`"unknown"` origin is treated as outside, so a library caller that forgets to say gets the safe
result: no correction of the owner's thoughts. The owner's text can correct anything. You decide
which rows are the owner's, normally from a column that records where a thought came from:
list the source types you write yourself in `OWNER_SOURCES` (or set `origin` directly on each
candidate). Imported mail, calendar rows and pasted third-party text should not be on that list.

### Exports

- `supersede(candidates: readonly SupersedeCandidate[], query: string): SupersedeResult`
- `supersedePage(result: SupersedeResult, offset: number, limit: number): SupersedePage`
- `candidateFromRow(row: CandidateRow, ownerSources: readonly string[]): SupersedeCandidate`
- `originFromSource(sourceType: string | null | undefined, ownerSources: readonly string[]): SupersedeOrigin`
- `originMayCorrect(n, older): boolean`
- Helpers: `queryTerms`, `correctionNeed`, `hasCorrectionCue`, `hasRetraction`, `figures`,
  `namedWords`, `stem`, `matchedTerms`, and `CORRECTION_ORDERING_VERSION`.

`SupersedeCandidate` is `{ id: string; content: string; occurredAtMs: number; entityIds?: string[];
origin?: "owner" | "outside" | "unknown" }`. `SupersedeResult` is `{ order: string[];
correctedBy: Map<string, string> }`. `supersedePage` only keeps a label when its corrector is on the
same page; a corrected thought whose corrector was cut is dropped rather than shown as current.

## Expected Outcome

With the example above, a search for "How many seats is the renewal?" returns the correction first
and the 52-seat thought right after it, with `correctedBy` pointing at the correction. Thoughts no
correction touches keep their relative order. `deno test` reports all tests passing.

## Troubleshooting

**Issue: a correction is not moving ahead of the older thought**
Solution: check that the correction has a cue word and states a figure (or retracts), that it is
newer by timestamp, and that it shares at least two query terms with the older thought. With no
entities supplied it must share one more term than that. Also check its `origin`: an outside or
missing origin never corrects an owner thought.

**Issue: nothing is ever corrected**
Solution: rows whose origin is missing are treated as outside. Make sure `OWNER_SOURCES` lists your
own source types, or set `origin: "owner"` on your own thoughts.

**Issue: a corrected thought vanished from a page**
Solution: that is intended. When the corrector falls outside the page window the old thought is
dropped instead of being shown as current. Request a larger page or fetch the corrector's page.
