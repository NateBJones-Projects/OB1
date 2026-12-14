# Secret Detection and Redaction

> A dependency-free Deno/TypeScript library that finds API keys, tokens, passwords and other secrets in text and replaces them with typed placeholders before anything is stored or sent to a model.

## What It Does

Open Brain captures whatever you paste into it, and sometimes that includes a pasted `.env` line, a database URL with a password, or a card number. This recipe gives you two pure, synchronous functions to run before a write or a model call:

- **`detectSecretPatterns(text)`** answers a closed verdict: `clear`, or `hold` with the kinds it found (`github_token`, `jwt`, `password_assignment`, ...). The verdict never contains the matched text, so you can log or store it safely.
- **`redactEnvelope(fields)`** replaces each secret with a placeholder such as `⟦redacted:password_assignment#1⟧` and returns per-kind counts. The context word stays, so `DB_PASSWORD=⟦redacted:password_assignment#1⟧` still reads.

It is a stricter replacement for loose regex lists such as `RESTRICTED_PATTERNS` in `integrations/enhanced-mcp/_shared/config.ts`. Those patterns fire on any nine-digit number or any 16-digit run, so random UUIDs and hashes get flagged. The detector never looks at bare numbers at all. Here every rule is anchored on a token prefix (`sk-`, `ghp_`, `AKIA`, ...), a key name (`password=`, `api_key:`) or a fixed header (`-----BEGIN ... PRIVATE KEY-----`). Where a prefix is short or a key name is common, an accept check reads the value and rejects prose, placeholders (`${TOKEN}`, `<token>`, `changeme`) and code (`password = getPassword(user)`).

### What it recognises

| Group | Kinds |
|-------|-------|
| Keys and tokens (detector and redactor) | `sk_key`, `stripe_key`, `github_token`, `slack_token`, `aws_access_key_id`, `google_credential`, `supabase_secret_key`, `telegram_bot_token`, `jwt`, `bearer_token`, `private_key_block`, `url_credentials` |
| Passwords and credentials (detector and redactor) | `password_assignment`, `credential_assignment`, plus `passphrase` (redactor) |
| Password-manager pointers (detector only) | `op_reference`. A redaction keeps these, because a pointer is what a secret should become. |
| Government ids, cards, bank, identity documents, codes (redactor only) | `ssn`, `itin`, `card_number`, `card_cvv`, `card_expiry`, `bank_account`, `aba_routing`, `iban`, `swift_bic`, `drivers_license`, `passport_number`, `a_number`, `medicare_mbi`, `known_traveler`, `military_id`, `one_time_code`, `backup_codes`, `pin`, `security_answer` |

Digit-only kinds need a context word within a short window ("SSN", "routing", "passport"), and where a checksum exists (Luhn, ABA, IBAN mod-97) it must pass too. The one exception is card numbers: a standalone run of 13 to 16 digits that passes Luhn at a real issuer prefix (Visa, Mastercard, Amex and so on) is redacted with no card word, because that is what a pasted card looks like. About one random 16-digit number in 25 meets that test, so the redactor will occasionally replace a long numeric id; 17 to 19 digit runs still need a card word.

### Guarantees

- **Linear time.** Every pattern is anchored and uses only bounded or single-class quantifiers. The tests time each rule on 1 MiB of adversarial near misses.
- **Measured false positives.** The detector must hold none of 25 families of ids, hashes and UUIDs, 5,000 seeded samples each. The redactor must redact none of 24 of those families (all but bare 16-digit runs, see above), 2,000 samples each, both bare and beside every context word.
- **Fail closed.** Input that is not text, or is over 4 MiB in total, is held (`unscannable` or `over_scan_limit`); the redactor throws `SecretRedactionError` instead of passing it through.
- **Idempotent.** Re-redacting a redacted envelope changes nothing, and a kind's ordinals continue after the ones already present.
- **Pure.** No network, filesystem, clock, randomness or npm dependency. The tests check the import graph.

### Sensitivity tiers

OB1 already uses three tiers on `thoughts.sensitivity_tier`: `standard`, `personal`, `restricted`. This library uses the same three names, with the highest tier winning:

| Signal | Tier |
|--------|------|
| `detectSecretPatterns` holds, or `redactEnvelope` returns any redaction | `restricted` |
| A `personal` literal rule matches (`classifySensitivity`) | `personal` |
| Nothing matches | `standard` |

`classifySensitivity(text, rules)` takes your own literal rules (`{ tier, literal }`); the library ships none. Combine the two signals with `maxSensitivityTier`.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md))
- [Deno](https://deno.com) 2 or later, to run the tests locally
- Supabase Edge Functions, if you want to run it at capture time (the library needs no extra secrets or services)

## Steps

1. **Get the folder.** Clone or pull OB1 and open `recipes/secret-detection/`. The library is the `.ts` files at the top level; `tests/` holds the synthetic corpora and tests.

2. **Run the tests.**

   ```bash
   cd recipes/secret-detection
   deno test --no-lock --allow-read tests/
   ```

   `--allow-read` is only for the import-graph check, which reads the library's own files. `--no-lock` keeps Deno from writing a `deno.lock` into the folder.

3. **Try it on your own text.**

   ```ts
   import { detectSecretPatterns, redactEnvelope } from "./mod.ts";

   detectSecretPatterns("deploy notes: DB_PASSWORD=Hq7vLm2pXc9r then restart");
   // { outcome: "hold", reason: "secret_pattern", kinds: ["password_assignment"], ... }

   redactEnvelope(["deploy notes: DB_PASSWORD=Hq7vLm2pXc9r then restart"]).fields;
   // ["deploy notes: DB_PASSWORD=⟦redacted:password_assignment#1⟧ then restart"]
   ```

4. **Copy it into an Edge Function.** An Edge Function deploys only its own folder, so copy every top-level `.ts` file (not `tests/`) into your function's `_shared/secret-detection/` folder. Keep the header in `mod.ts`; it names this folder and the library version, so you can tell later which copy you have.

5. **Call it before the write.** In your capture path, redact the content (and any free-text metadata) in one envelope before you embed or store it, and set the tier from the result:

   ```ts
   import {
     classifySensitivity,
     maxSensitivityTier,
     redactEnvelope,
   } from "../_shared/secret-detection/mod.ts";

   const { fields: [safeContent], redactions } = redactEnvelope([content]);
   const tier = maxSensitivityTier(
     redactions.length > 0 ? "restricted" : "standard",
     classifySensitivity(safeContent, myLiteralRules),
   );
   ```

   If you would rather refuse than redact, call `detectSecretPatterns` and reject on `outcome === "hold"`. Either way, log only the kinds and counts, never the text.

## Expected Outcome

`deno test --no-lock --allow-read tests/` reports `409 passed | 0 failed` (8 classify, 148 detector, 27 false-positive, 31 guarantee and 195 redaction tests). The timing tests run in a few seconds on a laptop.

Once wired into capture, a thought containing a pasted key is stored with a placeholder where the key was, `sensitivity_tier` is `restricted`, and searching for any piece of the original key finds nothing.

## What Is Not Included

- **Wallet seed phrases.** Detecting a seed phrase needs the 2,048-word BIP-39 list and a SHA-256 checksum; both were left out to keep the library small. Add them if your users paste wallet material.
- **Health and legal terms.** This library covers secrets and identifiers only. Topic-based sensitivity (medications, diagnoses) belongs in your own `classifySensitivity` literal rules.

## Troubleshooting

**Issue: a placeholder such as `${API_KEY}` or `<token>` is not flagged**
Solution: that is intended. Template values, `changeme`, `your-api-key`, `********` and similar are recognised as placeholders, not secrets. Test with a generated-looking value (mixed case and digits, 12 or more characters).

**Issue: `password = something` in code is not flagged, but `password=something` is**
Solution: also intended. A spaced `password = value` with no digit or symbol reads as code assigning one identifier to another; a tight `password=value` reads as an env file or query string. Quoted values are always treated as values.

**Issue: the tests fail with `Requires read access`**
Solution: add `--allow-read`. Only the import-graph test reads files, and only inside this folder.

**Issue: a `deno.lock` file appeared in the folder**
Solution: delete it and run with `--no-lock`. The library has no dependencies to lock; only the tests import `jsr:@std/assert`.

**Issue: a timing test fails on a slow CI machine**
Solution: the thresholds (250 ms per rule, 3 s per redaction on 1 MiB) are generous for a laptop. A failure on a fast machine means a pattern lost its linear-time property; check any rule you changed for nested or overlapping quantifiers.
