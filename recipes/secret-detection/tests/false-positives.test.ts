// The false-positive measurement, reproducible from this file: 25 id families (SECRET_ID_FAMILIES)
// x 5,000 seeded samples each, plus one seeded 2,000-line log of mixed ids, must hold nothing. A
// loose "16 digits in a row" card pattern matches random UUIDs about one time in 800; every rule
// here needs a prefix, key or header, so UUIDs and hex hashes have no way to match. The draw is
// seeded, so a failure reproduces exactly.

import { assertEquals } from "jsr:@std/assert@1.0.19";
import { detectSecretPatterns } from "../detector.ts";
import { SECRET_ID_FAMILIES, syntheticRandom } from "./synthetic-corpus.ts";

const SAMPLES_PER_FAMILY = 5_000;
const FAMILY_COUNT = 25;

Deno.test("false positives: measures every family the report counts", () => {
  assertEquals(Object.keys(SECRET_ID_FAMILIES).length, FAMILY_COUNT);
});

Object.entries(SECRET_ID_FAMILIES).forEach(([name, draw], index) => {
  Deno.test(`false positives: ${name}: 0 held in 5,000`, () => {
    const rng = syntheticRandom(0x1d5 + index);
    let held = 0;
    for (let i = 0; i < SAMPLES_PER_FAMILY; i++) {
      if (detectSecretPatterns(draw(rng)).outcome === "hold") held++;
    }
    assertEquals(held, 0);
  });
});

Deno.test("false positives: holds nothing in a long log of mixed ids", () => {
  const rng = syntheticRandom(0xfa15e);
  const families = Object.values(SECRET_ID_FAMILIES);
  const lines = Array.from({ length: 2_000 }, (_, i) => {
    const draw = families[i % families.length];
    return draw === undefined ? "" : `line ${i}: ${draw(rng)} ok`;
  });
  assertEquals(detectSecretPatterns(lines.join("\n")).outcome, "clear");
});
