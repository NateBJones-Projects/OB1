// The detector's structural guarantees: no verdict ever carries input text, the library's import
// graph cannot reach I/O, a network, a clock or randomness, and every pattern stays linear on
// 1 MiB of adversarial input. The import-graph check reads the library folder (--allow-read).

import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { detectSecretPatterns, SECRET_DETECTOR_VERSION } from "../detector.ts";
import { matchesSecretRule, SECRET_RULES } from "../rules.ts";
import {
  SECRET_MATCH_KINDS,
  SECRET_PATTERN_KINDS,
  SECRET_PATTERN_REASON,
  type SecretPatternVerdict,
} from "../types.ts";
import {
  SECRET_ID_FAMILIES,
  SECRET_NEGATIVES,
  SECRET_POSITIVES,
  SECRET_POSITIVES_ALT,
  syntheticRandom,
} from "./synthetic-corpus.ts";

function assertClosedShape(verdict: SecretPatternVerdict): void {
  assertEquals(Object.keys(verdict).sort(), ["detectorVersion", "kinds", "outcome", "reason"]);
  assertEquals(verdict.detectorVersion, SECRET_DETECTOR_VERSION);
  if (verdict.outcome === "clear") {
    assertEquals(verdict.reason, null);
    assertEquals(verdict.kinds, []);
  } else {
    assertEquals(verdict.outcome, "hold");
    assertEquals(verdict.reason, SECRET_PATTERN_REASON);
    assert(verdict.kinds.length > 0);
    for (const kind of verdict.kinds) assert(SECRET_PATTERN_KINDS.includes(kind));
  }
}

const allPositives = [SECRET_POSITIVES, SECRET_POSITIVES_ALT].flatMap((corpus) =>
  SECRET_MATCH_KINDS.flatMap((kind) => corpus[kind])
);

// no verdict ever carries input text

Deno.test("no text: has a closed shape for every positive, negative and id sample", () => {
  const rng = syntheticRandom(7);
  const ids = Object.values(SECRET_ID_FAMILIES).flatMap((draw) =>
    Array.from({ length: 20 }, () => draw(rng))
  );
  for (const text of [...allPositives, ...SECRET_NEGATIVES, ...ids]) {
    assertClosedShape(detectSecretPatterns(text));
  }
});

Deno.test("no text: names no fragment of any held secret", () => {
  for (const text of allPositives) {
    const verdict = detectSecretPatterns(text);
    assertEquals(verdict.outcome, "hold");
    const serialised = JSON.stringify(verdict);
    // Every 10-character window of the fixture, so no prefix, body or suffix can slip through.
    for (let i = 0; i + 10 <= text.length; i += 5) {
      assertEquals(serialised.includes(text.slice(i, i + 10)), false);
    }
  }
});

Deno.test("no text: carries no text on the fail-closed paths either", () => {
  const canary = "Zqxcanary9Vwk";
  for (
    const input of [
      [canary, 7],
      { canary },
      `${canary}${"a".repeat(5 * 1024 * 1024)}`,
    ] as unknown as string[]
  ) {
    const verdict = detectSecretPatterns(input);
    assertClosedShape(verdict);
    assertEquals(JSON.stringify(verdict).includes("canary"), false);
  }
});

// import graph (no network, filesystem, clock or randomness)

const folder = new URL("../", import.meta.url);
const sources = [...Deno.readDirSync(folder)]
  .filter((entry) => entry.isFile && entry.name.endsWith(".ts"))
  .map((entry) => entry.name);

Deno.test("import graph: finds the library's source files", () => {
  for (const name of ["detector.ts", "rules.ts", "types.ts", "redact.ts", "mod.ts"]) {
    assert(sources.includes(name), name);
  }
});

for (const name of sources) {
  Deno.test(`import graph: ${name} imports only sibling modules`, () => {
    const source = Deno.readTextFileSync(new URL(name, folder));
    const specifiers = [...source.matchAll(/^\s*(import|export)\s[^;]*?from\s+"([^"]+)"/gms)];
    for (const [, , specifier = ""] of specifiers) {
      assert(/^\.\/[a-z0-9-]+\.ts$/.test(specifier), specifier);
      assert(sources.includes(specifier.replace(/^\.\//, "")), specifier);
    }
    assertEquals(
      /\brequire\(|\bimport\(|\bfetch\(|\bprocess\.|\bconsole\.|\bDeno\.|Date\.now|new Date|setTimeout|setInterval|Math\.random|performance\./
        .test(source),
      false,
    );
  });
}

// pattern cost on 1 MiB of adversarial input

const MIB = 1024 * 1024;
const fill = (unit: string): string => unit.repeat(Math.ceil(MIB / unit.length)).slice(0, MIB);
// Repeated prefixes, keys and separators: the inputs that would make an overlapping or nested
// quantifier rescan the same characters once per candidate.
const generic = [
  "a",
  " ",
  "=",
  ":",
  "password=",
  "password:a",
  "password=password=",
  "token=token=",
  "secret:secret:",
  "api_key=x",
  "--password a",
  "bearer ",
  "Bearer aaaaaaaaaaaaaaaaaaaa==a",
  "sk-",
  "sk-a",
  "eyJ",
  "eyJaaaaaaaaa.",
  "op://a/b",
  "a://b:c",
  "a://b:c@",
  "-----BEGIN A ",
  "1//0a",
  "xoxb-a",
  "AKIA",
  "12345678:",
  "hooks.slack.com/services/TAAAAAAA/",
].map(fill);
const unterminated = ["password=a", "token=a", "--password a", "bearer a"].map(
  (unit) => `${fill(unit).slice(0, MIB - 1)}(`,
);

const bestOfThree = (run: () => void): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    run();
    best = Math.min(best, performance.now() - start);
  }
  return best;
};

SECRET_RULES.forEach((rule, index) => {
  Deno.test(`cost: ${rule.kind} #${index} stays under 250 ms`, () => {
    // Near misses: each positive with its last character removed, repeated.
    const nearMisses = allPositives.slice(0, 40).map((text) => fill(`${text.slice(0, -1)} `));
    for (const [n, input] of [...nearMisses, ...generic, ...unterminated].entries()) {
      const elapsed = bestOfThree(() => matchesSecretRule(rule, input));
      assert(elapsed < 250, `${rule.kind} input ${n}: ${Math.round(elapsed)} ms`);
    }
  });
});

Deno.test("cost: scans a full-size adversarial text end to end in bounded time", () => {
  for (const [n, input] of [...generic, ...unterminated].entries()) {
    const elapsed = bestOfThree(() => detectSecretPatterns(input));
    assert(elapsed < 2_000, `input ${n}: ${Math.round(elapsed)} ms`);
  }
});
