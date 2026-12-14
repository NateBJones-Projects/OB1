// The redaction catalogue's per-kind tests: every kind's synthetic set redacts with the right kind
// and ordinal and no substring of the value longer than three characters survives; every
// false-positive set gives zero redactions; the placeholder matches no rule, so redaction is
// idempotent.

import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  hasCardPrefix,
  passesAbaChecksum,
  passesIbanMod97,
  passesLuhn,
} from "../checks.ts";
import { detectSecretPatterns } from "../detector.ts";
import {
  containsRedactableSecret,
  redactedKindsIn,
  redactEnvelope,
  SecretRedactionError,
} from "../redact.ts";
import { REDACTION_KINDS, type RedactionKind, SHAPE_REDACTION_KINDS } from "../types.ts";
import { REDACTION_NEGATIVES, REDACTION_POSITIVES } from "./redaction-corpus.ts";
import { SECRET_ID_FAMILIES, syntheticRandom } from "./synthetic-corpus.ts";

/** Every substring of `value` longer than three characters, spaces and separators included. */
function fragments(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 4 <= value.length; i++) out.push(value.slice(i, i + 4));
  return out;
}

/**
 * No fragment of `value` survives in `output`. Placeholders are dropped first (their text is a
 * kind id, not the value), and a fragment the surrounding text itself holds (`ther` in "Mother's")
 * is context, not value. A fragment of separators only carries nothing of the value.
 */
function assertNoFragment(output: string, value: string, original = ""): void {
  const bare = output.replace(/⟦redacted:[a-z_]+#\d+⟧/g, "\u0000");
  const context = original.split(value).join("\u0000");
  for (const fragment of fragments(value)) {
    if (!/[A-Za-z0-9]/.test(fragment) || context.includes(fragment)) continue;
    assertEquals(bare.includes(fragment), false, `fragment ${JSON.stringify(fragment)}`);
  }
}

// the checks

Deno.test("checks: Luhn, card prefixes, ABA and IBAN", () => {
  assertEquals(passesLuhn("4242424242424242"), true);
  assertEquals(passesLuhn("4242424242424241"), false);
  assertEquals(hasCardPrefix("4242424242424242"), true);
  assertEquals(hasCardPrefix("1234567812345670"), false);
  assertEquals(hasCardPrefix("378282246310005"), true);
  assertEquals(passesAbaChecksum("021000021"), true);
  assertEquals(passesAbaChecksum("021000022"), false);
  assertEquals(passesIbanMod97("GB82WEST12345698765432"), true);
  assertEquals(passesIbanMod97("GB82WEST12345698765433"), false);
});

// every kind's synthetic set redacts with its kind and ordinal

Deno.test("positives: covers every kind in the catalogue", () => {
  const covered = new Set(REDACTION_POSITIVES.map((planted) => planted.kind));
  assertEquals([...REDACTION_KINDS].filter((kind) => !covered.has(kind)), []);
});

REDACTION_POSITIVES.forEach((planted, index) => {
  Deno.test(`positives: ${planted.kind} #${index}`, () => {
    assert(planted.value.length >= 3);
    assert(planted.text.includes(planted.value));
    const answer = redactEnvelope([planted.text]);
    assertEquals(answer.redactions, [{ kind: planted.kind, count: 1 }]);
    const [out = ""] = answer.fields;
    assert(out.includes(`⟦redacted:${planted.kind}#1⟧`));
    assertNoFragment(out, planted.value, planted.text);
    assertEquals(detectSecretPatterns(out).outcome, "clear");
  });
});

Deno.test("positives: numbers each kind's ordinals across the whole envelope", () => {
  const answer = redactEnvelope([
    "SSN 078-05-1120 and card 4242424242424242",
    "and SSN 219-09-9999",
    "title: card 5555555555554444",
  ]);
  assertEquals(answer.fields, [
    "SSN ⟦redacted:ssn#1⟧ and card ⟦redacted:card_number#1⟧",
    "and SSN ⟦redacted:ssn#2⟧",
    "title: card ⟦redacted:card_number#2⟧",
  ]);
  assertEquals(answer.redactions, [
    { kind: "ssn", count: 2 },
    { kind: "card_number", count: 2 },
  ]);
});

Deno.test("positives: keeps the context word and every field the envelope did not touch", () => {
  const answer = redactEnvelope(["SSN: 078-05-1120", "nothing here", ""]);
  assertEquals(answer.fields, ["SSN: ⟦redacted:ssn#1⟧", "nothing here", ""]);
});

Deno.test("positives: redacts every planted value at once without a fragment of any", () => {
  const fields = REDACTION_POSITIVES.map((planted) => planted.text);
  const answer = redactEnvelope(fields);
  const joined = answer.fields.join("\n");
  let context = fields.join("\n");
  for (const planted of REDACTION_POSITIVES) context = context.split(planted.value).join("\u0000");
  for (const planted of REDACTION_POSITIVES) assertNoFragment(joined, planted.value, context);
  const total = answer.redactions.reduce((sum, item) => sum + item.count, 0);
  assertEquals(total, REDACTION_POSITIVES.length);
});

// whole-value spans

Deno.test("spans: takes the part after a space, the suffix and the closing quote's contents", () => {
  for (
    const [text, value] of [
      ["password: hunter two and more", "hunter two and more"],
      ["password = 'ab cd ef gh'", "ab cd ef gh"],
      ['"password": "Tangerine Velvet 42!", "user": "x"', "Tangerine Velvet 42!"],
      ["password=abc123def&user=x", "abc123def"],
      ["secret: fennelquartzmeadow", "fennelquartzmeadow"],
    ] as const
  ) {
    const [out = ""] = redactEnvelope([text]).fields;
    assertNoFragment(out, value, text);
  }
});

Deno.test("spans: ends a loose value at a semicolon before a space, even when a bracket follows", () => {
  const text = 'wifi password: correct horse battery staple ; {"user":"sam"} (guest)';
  assertEquals(redactEnvelope([text]).fields, [
    'wifi password: ⟦redacted:password_assignment#1⟧ ; {"user":"sam"} (guest)',
  ]);
  assertEquals(redactEnvelope(["password: hunter22; door 4B"]).fields, [
    "password: ⟦redacted:password_assignment#1⟧; door 4B",
  ]);
});

Deno.test("spans: redacts a private key from BEGIN to END and an unterminated one to the end", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
  const begin = ["-----BEGIN", " PRIVATE KEY-----"].join("");
  const end = ["-----END", " PRIVATE KEY-----"].join("");
  const [closed = ""] = redactEnvelope([`before\n${begin}\n${body}\n${end}\nafter`]).fields;
  assertEquals(closed, "before\n⟦redacted:private_key_block#1⟧\nafter");
  const [open = ""] = redactEnvelope([`before ${begin}\n${body}`]).fields;
  assertEquals(open, "before ⟦redacted:private_key_block#1⟧");
});

Deno.test("spans: keeps a URL's host and path when it redacts the userinfo", () => {
  const [out = ""] = redactEnvelope(["postgres://app:Pa55w0rdX@db.example.com:5432/x"]).fields;
  assertEquals(out, "postgres://⟦redacted:url_credentials#1⟧@db.example.com:5432/x");
});

Deno.test("spans: merges overlapping kinds so no edge of either survives", () => {
  const answer = redactEnvelope(["password: card 4242424242424242 cvv 123"]);
  assertEquals(answer.fields, ["password: ⟦redacted:password_assignment#1⟧"]);
});

// idempotence

Deno.test("idempotence: changes nothing on an envelope it already redacted", () => {
  const first = redactEnvelope(REDACTION_POSITIVES.map((planted) => planted.text));
  const second = redactEnvelope(first.fields);
  assertEquals(second.fields, first.fields);
  assertEquals(second.redactions, []);
});

Deno.test("idempotence: continues a kind's ordinals after an earlier partial redaction", () => {
  const early = redactEnvelope(["card 4242424242424242 SSN 078-05-1120"], {
    kinds: SHAPE_REDACTION_KINDS,
  });
  assertEquals(early.fields, ["card ⟦redacted:card_number#1⟧ SSN 078-05-1120"]);
  const later = redactEnvelope([...early.fields, "card 5555555555554444"]);
  assertEquals(later.fields, [
    "card ⟦redacted:card_number#1⟧ SSN ⟦redacted:ssn#1⟧",
    "card ⟦redacted:card_number#2⟧",
  ]);
  assertEquals(later.redactions, [
    { kind: "ssn", count: 1 },
    { kind: "card_number", count: 1 },
  ]);
});

Deno.test("idempotence: names the kinds a sanitized envelope carries", () => {
  const answer = redactEnvelope(["SSN 078-05-1120", "PIN: 4931"]);
  assertEquals(redactedKindsIn(answer.fields), ["ssn", "pin"]);
});

// the shape subset leaves digit-run kinds for a later stage

Deno.test("shape subset: leaves digit-run kinds for a later stage", () => {
  const kept: RedactionKind[] = [
    "ssn",
    "itin",
    "bank_account",
    "aba_routing",
    "one_time_code",
    "pin",
    "passport_number",
    "drivers_license",
  ];
  for (const planted of REDACTION_POSITIVES.filter((item) => kept.includes(item.kind))) {
    const answer = redactEnvelope([planted.text], { kinds: SHAPE_REDACTION_KINDS });
    assertEquals(answer.fields, [planted.text]);
  }
});

// false positives: zero redactions

REDACTION_NEGATIVES.forEach((text, index) => {
  Deno.test(`false positives: negative #${index}`, () => {
    assertEquals(redactEnvelope([text]).redactions, []);
  });
});

Object.entries(SECRET_ID_FAMILIES)
  // Sixteen random digits pass Luhn at a card prefix about one time in 25: a card number by
  // shape, so the catalogue redacts them by design (no card word is required).
  .filter(([name]) => name !== "card_like_digits")
  .forEach(([name, draw], index) => {
    Deno.test(`false positives: ${name}: 0 redactions in 2,000, bare and beside every context word`, () => {
      const rng = syntheticRandom(0x2ed + index);
      const contexts = [
        "",
        "passport ",
        "SSN ",
        "account ",
        "routing ",
        "verification code ",
        "Medicare ",
        "DoD ID ",
        "Global Entry ",
        "driver's license ",
        "card ",
        "SWIFT ",
      ];
      let redacted = 0;
      for (let i = 0; i < 2_000; i++) {
        const sample = draw(rng);
        const context = contexts[i % contexts.length] ?? "";
        redacted += redactEnvelope([`${context}${sample}`]).redactions.length;
      }
      assertEquals(redacted, 0);
    });
  });

Deno.test("false positives: redacts none of 816 upper-case UUIDs beside a passport word", () => {
  const draw = SECRET_ID_FAMILIES.uuid_v4_upper;
  if (draw === undefined) throw new Error("no family");
  const rng = syntheticRandom(816);
  const lines = Array.from({ length: 816 }, () => `passport ref ${draw(rng)}`);
  assertEquals(redactEnvelope(lines).redactions, []);
});

// refusals and identity claims

Deno.test("refusals: throws a content-free error on input it cannot scan", () => {
  assertThrows(() => redactEnvelope([42 as unknown as string]), SecretRedactionError);
  assertThrows(
    () => redactEnvelope(["a".repeat(4 * 1024 * 1024 + 1)]),
    SecretRedactionError,
    "over_scan_limit",
  );
});

Deno.test("refusals: flags an identity claim that holds a redactable value", () => {
  assertEquals(containsRedactableSecret("client-7f3a"), false);
  assertEquals(containsRedactableSecret("SSN 078-05-1120"), true);
  assertEquals(containsRedactableSecret(42 as unknown as string), true);
});

// cost on 1 MiB of adversarial input

const MIB = 1024 * 1024;
const fill = (unit: string): string => unit.repeat(Math.ceil(MIB / unit.length)).slice(0, MIB);
for (
  const unit of [
    "a",
    "1",
    "1 ",
    "12-",
    "password: ",
    "password=a",
    "SSN 078-05-112",
    "card 4242 4242 ",
    "abandon ",
    "zoo zoo wallet ",
    "backup codes 1234 ",
    "GB82 WEST ",
    ["-----BEGIN", " PRIVATE KEY-----"].join(""),
    "a://b:c@",
    "Security question: ",
    "code 1234 ",
  ]
) {
  Deno.test(`cost: ${JSON.stringify(unit)} stays under 3 s`, () => {
    const input = fill(unit);
    const start = performance.now();
    redactEnvelope([input]);
    const elapsed = performance.now() - start;
    assert(elapsed < 3_000, `${Math.round(elapsed)} ms`);
  });
}
