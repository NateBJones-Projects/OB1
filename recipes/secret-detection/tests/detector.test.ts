// Detector behaviour on the synthetic corpus. Test names carry kinds and indexes only, never a
// fixture, so a run's output holds no token-shaped text.

import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert@1.0.19";
import {
  detectSecretPatterns,
  holdsSecretPattern,
  SECRET_DETECTOR_VERSION,
  SECRET_SCAN_MAX_CHARS,
} from "../detector.ts";
import { isPlaceholderValue, looksLikeSecretValue } from "../rules.ts";
import {
  SECRET_MATCH_KINDS,
  SECRET_PATTERN_KINDS,
  SECRET_PATTERN_REASON,
} from "../types.ts";
import { SECRET_NEGATIVES, SECRET_POSITIVES, SECRET_POSITIVES_ALT } from "./synthetic-corpus.ts";

const positives = (corpus: typeof SECRET_POSITIVES) =>
  SECRET_MATCH_KINDS.flatMap((kind) =>
    corpus[kind].map((text, index) => [kind, index, text] as const)
  );

// holds every synthetic secret with its kind

Deno.test("positives: has fixtures for every kind", () => {
  for (const kind of SECRET_MATCH_KINDS) assert(SECRET_POSITIVES[kind].length > 0, kind);
});

for (const [kind, index, text] of positives(SECRET_POSITIVES)) {
  Deno.test(`positives: ${kind} #${index}`, () => {
    const verdict = detectSecretPatterns(text);
    assertEquals(verdict.outcome, "hold");
    assertEquals(verdict.reason, SECRET_PATTERN_REASON);
    assert((verdict.kinds as readonly string[]).includes(kind));
  });
}

for (const [kind, index, text] of positives(SECRET_POSITIVES_ALT)) {
  Deno.test(`positives: second draw ${kind} #${index}`, () => {
    assert((detectSecretPatterns(text).kinds as readonly string[]).includes(kind));
  });
}

Deno.test("positives: holds a secret in the middle of a long ordinary paragraph", () => {
  const filler = "The plan moved the deploy to Thursday after the review. ".repeat(400);
  for (const [kind, , text] of positives(SECRET_POSITIVES)) {
    const kinds = detectSecretPatterns(`${filler}${text}\n${filler}`).kinds as readonly string[];
    assert(kinds.includes(kind), kind);
  }
});

// clears prose, docs, code and ids that only mention secrets

SECRET_NEGATIVES.forEach((text, index) => {
  Deno.test(`negatives: #${index}`, () => {
    const verdict = detectSecretPatterns(text);
    assertEquals(verdict.kinds, []);
    assertEquals(verdict.outcome, "clear");
    assertEquals(verdict.reason, null);
  });
});

Deno.test("negatives: clears the empty string and plain text", () => {
  assertEquals(detectSecretPatterns("").outcome, "clear");
  assertEquals(detectSecretPatterns("a short note about lunch").outcome, "clear");
});

// verdict shape

Deno.test("verdict: is the same frozen clear verdict for every clear input", () => {
  const a = detectSecretPatterns("one");
  const b = detectSecretPatterns(["two", "three"]);
  assertStrictEquals(a, b);
  assert(Object.isFrozen(a));
  assertEquals(a, {
    outcome: "clear",
    reason: null,
    kinds: [],
    detectorVersion: SECRET_DETECTOR_VERSION,
  });
});

Deno.test("verdict: lists every kind found, once each, in the declared order", () => {
  const text = [
    SECRET_POSITIVES.url_credentials[0],
    SECRET_POSITIVES.jwt[0],
    SECRET_POSITIVES.github_token[0],
    SECRET_POSITIVES.jwt[1],
  ].join(" and ");
  const verdict = detectSecretPatterns(text);
  assertEquals(verdict.kinds, ["github_token", "jwt", "url_credentials"]);
  assert(Object.isFrozen(verdict));
  assert(Object.isFrozen(verdict.kinds));
  const order = verdict.kinds.map((kind) => SECRET_PATTERN_KINDS.indexOf(kind));
  assertEquals(order, [...order].sort((x, y) => x - y));
});

Deno.test("verdict: answers one verdict for several texts", () => {
  const verdict = detectSecretPatterns([
    "subject line",
    SECRET_POSITIVES.op_reference[1] ?? "",
    SECRET_POSITIVES.slack_token[0] ?? "",
  ]);
  assertEquals(verdict.kinds, ["slack_token", "op_reference"]);
  assertEquals(holdsSecretPattern(["a", "b"]), false);
  assertEquals(holdsSecretPattern(["a", SECRET_POSITIVES.jwt[0] ?? ""]), true);
});

Deno.test("verdict: gives equal verdicts for equal input", () => {
  for (const [, , text] of positives(SECRET_POSITIVES)) {
    assertEquals(detectSecretPatterns(text), detectSecretPatterns(text));
  }
});

// fails closed

Deno.test("fails closed: holds what it cannot read instead of passing it", () => {
  for (const input of [null, undefined, 42, { text: "x" }, ["ok", 7], [Symbol("s")]]) {
    const verdict = detectSecretPatterns(input as unknown as string);
    assertEquals(verdict.outcome, "hold");
    assertEquals(verdict.reason, SECRET_PATTERN_REASON);
    assertEquals(verdict.kinds, ["unscannable"]);
  }
});

Deno.test("fails closed: holds input past the scan limit, counted across all texts", () => {
  const half = "a".repeat(SECRET_SCAN_MAX_CHARS / 2 + 1);
  assertEquals(detectSecretPatterns(half).outcome, "clear");
  assertEquals(detectSecretPatterns([half, half]).kinds, ["over_scan_limit"]);
});

// value checks

Deno.test("value checks: treats template and redacted values as placeholders", () => {
  for (
    const value of [
      "${TOKEN}",
      "$TOKEN",
      "%TOKEN%",
      "{{ secrets.TOKEN }}",
      "<token>",
      "********",
      "xxxxxxxx",
      "[redacted]",
      "your-api-key",
      "my_password",
      "changeme",
      "Password",
      "api.example.key",
    ]
  ) assertEquals(isPlaceholderValue(value), true, value);
  assertEquals(isPlaceholderValue("Zq7rKp2mWx9t"), false);
});

Deno.test("value checks: separates generated values from words, slugs and UUIDs", () => {
  assertEquals(looksLikeSecretValue("Zq7rKp2mWx9tLb4c", 12), true);
  assertEquals(looksLikeSecretValue("9f86d081884c7d659a2feaa0c55ad015", 12), true);
  assertEquals(looksLikeSecretValue("provisioned-through-the-link", 12), false);
  assertEquals(looksLikeSecretValue("rfc6750-notes-and-more", 12), false);
  assertEquals(looksLikeSecretValue("2f1c9a4e-7b3d-4c1e-9f0a-5d6e7f8a9b0c", 12), false);
  assertEquals(looksLikeSecretValue("Zq7rKp2m", 12), false);
});
