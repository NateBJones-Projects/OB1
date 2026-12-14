import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  candidateFromRow,
  correctionNeed,
  figures,
  hasCorrectionCue,
  matchedTerms,
  namedWords,
  originFromSource,
  originMayCorrect,
  queryTerms,
  supersede,
  supersedePage,
  type SupersedeCandidate,
  type SupersedeOrigin,
} from "./correction-ordering.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-10-01T12:00:00Z");
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function thought(
  n: number,
  content: string,
  day: number,
  options: { entities?: readonly string[]; origin?: SupersedeOrigin } = {},
): SupersedeCandidate {
  return {
    id: uid(n),
    content,
    occurredAtMs: START + day * DAY,
    entityIds: options.entities,
    origin: "origin" in options ? options.origin : "owner",
  };
}
const filler = (n: number, day = 0) =>
  thought(n, `Lunch notes ${n}: the team talked about the picnic menu.`, day);
const ids = (...ns: number[]) => ns.map(uid);

const QUERY = "How many seats is the renewal?";
const OLD = thought(1, "The renewal is 52 seats.", 0);
const FIXTURE = thought(2, "Correction: renewal is 48 seats, ignore the 52.", 4);

Deno.test("query terms and the need threshold", () => {
  assertEquals(queryTerms("What is the COUNT of renewal seats for Harbor?"), [
    "renewal",
    "seats",
    "harbor",
  ]);
  assertEquals(queryTerms("total number amount count"), []);
  assertEquals(
    queryTerms(
      "alpha beta gamma delta epsilon zeta theta iota kappa lambda omicron sigma tau upsilon",
    ).length,
    12,
  );
  assertEquals(queryTerms("renewal Renewal renewal"), ["renewal"]);
  assertEquals([0, 1, 2, 3, 4, 5, 6, 12].map(correctionNeed), [0, 1, 2, 3, 3, 4, 4, 4]);
});

Deno.test("matches stemmed whole words, never part of a word", () => {
  const terms = ["renews", "count"];
  assertEquals([...matchedTerms("The renewal was countersigned.", terms)], [0]);
  assertEquals([...matchedTerms("Renewed; recount pending.", terms)], [0]);
  assertEquals([...matchedTerms("Count the seats.", terms)], [1]);
  assertEquals([...matchedTerms("Two 48-seat renewals.", ["seat"])], [0]);
});

Deno.test("finds a correction or a retraction, never a report of one", () => {
  for (const text of [
    "Correction: 48 seats",
    "I retract the earlier number",
    "Retraction of the seat count",
    "Disregard the old figure",
    "Scratch that, it is 48",
    "I misspoke about the seats",
    "I was wrong about the seats",
    "Not what we posted yesterday",
    "ignore my note from Monday",
  ]) assert(hasCorrectionCue(text), text);
  for (const text of [
    "The seats were corrected in the sheet",
    "Correcting the sheet now",
    "Corrections are due Friday",
    "ignore it",
  ]) assert(!hasCorrectionCue(text), text);
});

Deno.test("states figures without dates or clock times; names capitalised words", () => {
  assertEquals([
    ...figures(
      "Moved to 14 Oct at 14:30 (2026-10-14T09:00:00Z), then July 1 at 3pm and 9:05 a.m.; 52 seats, $1,200, 0.5 FTE, 10/14.",
    ),
  ], ["52", "1200", "0.5"]);
  assertEquals([...figures("ignore the 52, may be 48")], ["52", "48"]);
  assertEquals(
    [...namedWords("Harbor Lane Goods met Sam Sample. We then met Quill, Inc.")],
    ["harbor", "sam", "we", "quill", "inc"],
  );
});

Deno.test("orders the correction ahead of the earlier thought, which is labelled", () => {
  const fused = [OLD, filler(3), filler(4), filler(5), filler(6), filler(7), FIXTURE, filler(8)];
  const result = supersede(fused, QUERY);
  assertEquals(result.order, ids(2, 1, 3, 4, 5, 6, 7, 8));
  assertEquals([...result.correctedBy], [[uid(1), uid(2)]]);
  const page = supersedePage(result, 0, 5);
  assertEquals(page.ids, ids(2, 1, 3, 4, 5));
  assertEquals([...page.correctedBy], [[uid(1), uid(2)]]);
});

Deno.test("corrects for each cue wording", () => {
  for (
    const wording of [
      "Correction: the renewal is 48 seats.",
      "Scratch that, the renewal is 48 seats.",
      "I misspoke: renewal is 48 seats.",
      "I was wrong, the renewal is 48 seats.",
      "Not what I said earlier; renewal seats are 48.",
      "Ignore the 52, the renewal is 48 seats.",
      "Retracting the renewal seat number: it is 48.",
      "Disregard my renewal note, 48 seats.",
      "Disregard what I said about the renewal seats.",
    ]
  ) {
    const result = supersede([OLD, filler(3), thought(2, wording, 3)], QUERY);
    assertEquals(result.order, ids(2, 1, 3), wording);
    assertEquals(result.correctedBy.get(uid(1)), uid(2), wording);
  }
});

Deno.test("acknowledgements and reports of a correction correct nothing", () => {
  for (
    const text of [
      "Thanks for the correction on the renewal seats, noted.",
      "Correction noted: the renewal stays at 52 seats.",
      "Correction: the renewal seats.",
      "The renewal seats were corrected in the sheet.",
      "Correcting the renewal seats sheet now.",
      "Correction logged on 2026-10-14 for the renewal seats.",
      "Correction on Oct 14 at 9:30 for the renewal seats.",
    ]
  ) {
    const result = supersede([OLD, filler(3), thought(2, text, 3)], QUERY);
    assertEquals(result.correctedBy.size, 0, text);
    assertEquals(result.order, ids(1, 3, 2), text);
  }
});

Deno.test("an acknowledgement saved after a correction does not crowd it out", () => {
  const ack = thought(9, "Thanks for the correction on the renewal seats.", 6);
  const result = supersede([ack, OLD, filler(3), filler(4), FIXTURE], QUERY);
  assertEquals(result.order, ids(9, 2, 1, 3, 4));
  assertEquals(result.correctedBy.get(uid(1)), uid(2));
  assertEquals(result.correctedBy.has(uid(9)), false);
  assertEquals(supersedePage(result, 0, 2).ids, ids(9, 2));
});

Deno.test("a newer thought with no cue, or an older correction, relabels nothing", () => {
  const plain = supersede([OLD, filler(3), thought(2, "The renewal is 48 seats.", 3)], QUERY);
  assertEquals(plain.order, ids(1, 3, 2));
  assertEquals(plain.correctedBy.size, 0);
  const early = thought(2, "Correction: renewal is 48 seats.", 0);
  const later = thought(1, "The renewal is 52 seats.", 3);
  assertEquals(supersede([later, early], QUERY).correctedBy.size, 0);
});

Deno.test("orders thoughts saved at one instant by id", () => {
  const sameTime = thought(5, "Correction: renewal is 48 seats.", 0);
  assertEquals(supersede([OLD, sameTime], QUERY).correctedBy.get(uid(1)), uid(5));
  const lowerId = thought(1, "Correction: renewal is 48 seats.", 0);
  const higherId = thought(5, "The renewal is 52 seats.", 0);
  assertEquals(supersede([higherId, lowerId], QUERY).correctedBy.size, 0);
});

Deno.test("finds the short correction from a long natural question", () => {
  const question =
    "Can you remind me how many seats the Harbor Lane renewal ended up at after all the back and forth?";
  const older = thought(1, "Harbor Lane renewal: 52 seats.", 0);
  const correction = thought(2, "Correction: Harbor renewal is 48 seats, ignore the 52.", 2);
  const result = supersede([older, filler(3), correction], question);
  assertEquals(result.order, ids(2, 1, 3));
  assertEquals(result.correctedBy.get(uid(1)), uid(2));
});

Deno.test("entities: both linked need overlap; missing entities need one more shared term", () => {
  const a = uid(701), b = uid(702);
  const linked = thought(1, "The renewal is 52 seats.", 0, { entities: [a] });
  const otherEntity = thought(2, "Correction: renewal is 48 seats.", 3, { entities: [b] });
  assertEquals(supersede([linked, otherEntity], QUERY).correctedBy.size, 0);
  const sameEntity = thought(2, "Correction: renewal is 48 seats.", 3, { entities: [b, a] });
  assertEquals(supersede([linked, sameEntity], QUERY).correctedBy.get(uid(1)), uid(2));
  // No entities supplied at all: both terms of a two-term query must be shared.
  assertEquals(supersede([OLD, FIXTURE], QUERY).correctedBy.get(uid(1)), uid(2));
  // Three terms, need 3, so a correction sharing only two of them is not an older match anyway;
  // with four terms need is 3 and the corrector must then share min(2,3)+1 = 3.
  const q4 = "renewal seats region plan";
  const older = thought(1, "Renewal seats for the region plan: 52.", 0);
  const twoShared = thought(2, "Correction: renewal seats are 48.", 3);
  assertEquals(supersede([older, twoShared], q4).correctedBy.size, 0);
  const threeShared = thought(2, "Correction: renewal seats for the region are 48.", 3);
  assertEquals(supersede([older, threeShared], q4).correctedBy.get(uid(1)), uid(2));
  // The same two-term overlap passes when both sides carry a shared entity.
  const o2 = thought(1, "Renewal seats for the region plan: 52.", 0, { entities: [a] });
  const c2 = thought(2, "Correction: renewal seats are 48.", 3, { entities: [a] });
  assertEquals(supersede([o2, c2], q4).correctedBy.get(uid(1)), uid(2));
});

Deno.test("a correction naming another name does not label a thought on the same words", () => {
  const harbor = thought(1, "Harbor renewal is 52 seats.", 0);
  const quill = thought(2, "Correction: Quill renewal is 48 seats.", 3);
  assertEquals(supersede([harbor, quill], "Harbor renewal seats").correctedBy.size, 0);
  const named = thought(2, "Correction: Harbor renewal is 48 seats.", 3);
  assertEquals(supersede([harbor, named], "Harbor renewal seats").correctedBy.get(uid(1)), uid(2));
});

Deno.test("a retraction with no figure corrects a plain thought, never another correction", () => {
  const retract = thought(3, "Disregard what I said about the renewal seats.", 5);
  assertEquals(supersede([OLD, retract], QUERY).correctedBy.get(uid(1)), uid(3));
  assertEquals(supersede([FIXTURE, retract], QUERY).correctedBy.has(uid(2)), false);
});

Deno.test("a chain keeps the newest first and every page label names a returned thought", () => {
  const middle = thought(2, "Correction: the renewal is 48 seats, ignore the 52.", 2);
  const newest = thought(3, "Correction: renewal is 50 seats, I misspoke about the 48.", 4);
  const result = supersede([OLD, filler(4), middle, filler(5), newest], QUERY);
  assertEquals(result.order, ids(3, 2, 1, 4, 5));
  assertEquals(result.correctedBy.get(uid(1)), uid(3));
  assertEquals(result.correctedBy.get(uid(2)), uid(3));
  for (const limit of [1, 2, 3, 4, 5]) {
    const page = supersedePage(result, 0, limit);
    for (const [id, corrector] of page.correctedBy) {
      assert(page.ids.includes(id));
      assert(page.ids.includes(corrector));
    }
  }
  assertEquals(supersedePage(result, 0, 2).ids, ids(3, 2));
});

Deno.test("drops a corrected thought whose corrector is not on its page", () => {
  const result = supersede([filler(3), filler(4), OLD, filler(5), FIXTURE], QUERY);
  assertEquals(result.order, ids(3, 4, 2, 1, 5));
  assertEquals(supersedePage(result, 3, 3).ids, ids(5));
  assertEquals(supersedePage(result, 3, 3).correctedBy.size, 0);
  const cut = { order: ids(1, 2, 3), correctedBy: new Map([[uid(1), uid(2)]]) };
  assertEquals(supersedePage(cut, 0, 3).ids, ids(2, 3));
  const pre = { order: ids(2, 1, 3), correctedBy: new Map([[uid(1), uid(2)]]) };
  assertEquals(supersedePage(pre, 0, 1).ids, ids(2));
});

Deno.test("brings a correction back from deep in the candidate list", () => {
  const fused = [OLD, ...Array.from({ length: 240 }, (_, i) => filler(100 + i)), FIXTURE];
  const result = supersede(fused, QUERY);
  assertEquals(result.order.slice(0, 3), ids(2, 1, 100));
  assertEquals(result.order.length, fused.length);
});

Deno.test("matches CJK terms as substrings", () => {
  const older = thought(1, "续约席位数：52", 0);
  const correction = thought(2, "Correction: 续约席位数改为48", 3);
  const result = supersede([older, correction], "续约席位数");
  assertEquals(result.order, ids(2, 1));
  assertEquals(result.correctedBy.get(uid(1)), uid(2));
});

Deno.test("changes nothing with no usable term, one candidate, or a repeated id", () => {
  assertEquals(supersede([OLD, filler(3), FIXTURE], "the of and").order, ids(1, 3, 2));
  assertEquals(supersede([FIXTURE], QUERY).order, ids(2));
  assertEquals(supersede([OLD, FIXTURE, OLD], QUERY).correctedBy.size, 0);
});

Deno.test("leaves every thought no correction touches in its ranked order", () => {
  const fused = [filler(10), OLD, filler(11), filler(12), FIXTURE, filler(13)];
  const order = supersede(fused, QUERY).order;
  assertEquals(order.filter((id) => id >= uid(10)), ids(10, 11, 12, 13));
  assert(order.indexOf(uid(2)) < order.indexOf(uid(1)));
});

Deno.test("does not change the input list", () => {
  const fused = [OLD, filler(3), FIXTURE];
  const copy = structuredClone(fused);
  supersede(fused, QUERY);
  assertEquals(fused, copy);
});

// ---- origin rule ----

const ownerNote = thought(1, "The renewal is 52 seats.", 0, { origin: "owner" });
const fix = (origin: SupersedeOrigin | undefined) =>
  thought(2, "Correction: renewal is 48 seats, ignore the 52.", 3, { origin });

Deno.test("origin table: only owner corrects owner; unknown and absent act as outside", () => {
  const table: [SupersedeOrigin | undefined, SupersedeOrigin | undefined, boolean][] = [
    ["owner", "owner", true],
    ["owner", "outside", true],
    ["owner", "unknown", true],
    ["owner", undefined, true],
    ["outside", "outside", true],
    ["unknown", "outside", true],
    [undefined, "outside", true],
    ["outside", "owner", false],
    ["unknown", "owner", false],
    [undefined, "owner", false],
  ];
  for (const [n, older, may] of table) assertEquals(originMayCorrect(n, older), may);
});

Deno.test("outside, unknown or unmarked text never corrects the owner's thought", () => {
  for (const origin of ["outside", "unknown", undefined] as const) {
    const result = supersede([ownerNote, fix(origin)], QUERY);
    assertEquals(result.correctedBy.size, 0, String(origin));
    assertEquals(result.order, ids(1, 2));
  }
});

Deno.test("outside corrects outside; the owner corrects outside and owner", () => {
  const email = thought(1, "The renewal is 52 seats.", 0, { origin: "outside" });
  assertEquals(supersede([email, fix("outside")], QUERY).correctedBy.get(uid(1)), uid(2));
  assertEquals(supersede([email, fix("owner")], QUERY).correctedBy.get(uid(1)), uid(2));
  assertEquals(supersede([ownerNote, fix("owner")], QUERY).correctedBy.get(uid(1)), uid(2));
});

Deno.test("origin helpers: source-type allowlist and row adapter", () => {
  assertEquals(originFromSource("mcp", ["mcp"]), "owner");
  assertEquals(originFromSource("gmail_import", ["mcp"]), "outside");
  assertEquals(originFromSource(null, ["mcp"]), "outside");
  const c = candidateFromRow(
    { id: uid(1), content: "x", created_at: "2026-10-01T12:00:00Z", source_type: "mcp" },
    ["mcp"],
  );
  assertEquals(c.origin, "owner");
  assertEquals(c.occurredAtMs, START);
});
