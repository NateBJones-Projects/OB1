// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// The secret-shape rules. Every rule is anchored on a token prefix, a key name or a fixed header,
// never on entropy alone, so a random id, hash or UUID cannot match without that context: that is
// the failure a loose "16 digits in a row" card pattern has (a random UUID holds such a run about
// one time in 800). Where a prefix is short or a key name is common, `accept` checks the captured
// value and rejects prose, placeholders and code.
//
// Every pattern is linear on hostile input: a lookbehind or a literal anchors where a match can
// start, quantifiers are on one character class each, and no unbounded repetition is nested
// (tests/guarantees.test.ts times each one on 1 MiB of near misses).

import type { SecretMatchKind } from "./types.ts";

export interface SecretRule {
  readonly kind: SecretMatchKind;
  /** Global, so the detector can walk every candidate until one is accepted. */
  readonly pattern: RegExp;
  /** Absent: every match counts. Reads only the match's groups; returns a boolean, never text. */
  readonly accept?: (match: RegExpMatchArray) => boolean;
}

/** Values a person writes in place of a secret: `${VAR}`, `<token>`, `***`, `your-api-key`. */
const PLACEHOLDER_WORDS: ReadonlySet<string> = new Set([
  "bar",
  "baz",
  "changeme",
  "empty",
  "example",
  "false",
  "foo",
  "hidden",
  "masked",
  "nil",
  "none",
  "null",
  "optional",
  "pass",
  "passphrase",
  "passwd",
  "password",
  "placeholder",
  "redacted",
  "required",
  "secret",
  "string",
  "tbd",
  "text",
  "todo",
  "token",
  "true",
  "undefined",
  "unset",
  "value",
]);

export function isPlaceholderValue(value: string): boolean {
  if (value.length === 0 || /^[$%{<*[(\\#!]/.test(value)) return true;
  // A redaction placeholder (`⟦redacted:<kind>#<n>⟧`) or part of one is never a value, so a
  // sanitized envelope re-scanned by these rules stays clear and redaction stays idempotent.
  if (/[⟦⟧]/u.test(value)) return true;
  if (/^(.)\1*$/s.test(value)) return true;
  const lower = value.toLowerCase();
  if (PLACEHOLDER_WORDS.has(lower)) return true;
  if (/^(?:your|my|some)[_-]/.test(lower)) return true;
  return /(?:^|[._-])(?:example|placeholder|redacted|changeme)(?:$|[._-])/.test(lower);
}

/** `req.body.password`, `env.DB_PASSWORD`, `config.secret`: a code expression, not a value. */
function isDottedIdentifier(value: string): boolean {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value);
}

interface ValueShape {
  readonly upper: number;
  readonly lower: number;
  readonly digit: number;
  readonly other: number;
  /** The longest run of ASCII letters and digits. */
  readonly longestRun: number;
}

function valueShape(value: string): ValueShape {
  let upper = 0;
  let lower = 0;
  let digit = 0;
  let other = 0;
  let run = 0;
  let longestRun = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isUpper) upper++;
    else if (isLower) lower++;
    else if (isDigit) digit++;
    else other++;
    if (isUpper || isLower || isDigit) {
      run++;
      if (run > longestRun) longestRun = run;
    } else run = 0;
  }
  return { upper, lower, digit, other, longestRun };
}

/**
 * Whether a value standing where a credential goes looks generated rather than written: it has a
 * digit and a letter, and either mixes upper and lower case (base62 and base64 keys) or carries an
 * unbroken alphanumeric run of 16 or more with at least four digits and four letters (hex and
 * base32 keys). Prose (`provisioned`), slugs (`rfc6750-notes`) and UUIDs (runs of 12) fail.
 */
export function looksLikeSecretValue(value: string, minLength: number): boolean {
  if (value.length < minLength || isPlaceholderValue(value)) return false;
  const shape = valueShape(value);
  if (shape.digit === 0 || shape.upper + shape.lower === 0) return false;
  if (shape.upper > 0 && shape.lower > 0) return true;
  return shape.longestRun >= 16 && shape.digit >= 4 && shape.upper + shape.lower >= 4;
}

const group = (match: RegExpMatchArray, name: string): string => match.groups?.[name] ?? "";

/**
 * A password's value: not a placeholder or a code expression, and either carries a digit or a
 * symbol, or is written as a tight `password=value` (an env file or a query string) rather than
 * `password = value`, which is how code assigns one identifier to another.
 */
function acceptPassword(match: RegExpMatchArray): boolean {
  const value = group(match, "value");
  if (value.length < 4 || isPlaceholderValue(value) || isDottedIdentifier(value)) return false;
  const shape = valueShape(value);
  if (shape.digit > 0 || shape.other > 0) return true;
  return group(match, "sep") === "=" && group(match, "space") === "";
}

/**
 * An assigned value's character class: stops at whitespace, quotes, brackets, list separators and
 * `:` or `=`. Excluding the separators keeps the assignment rules linear: one candidate's value can
 * never run across the next key's separator, so no two candidates rescan the same characters.
 * Base64 padding is taken after the value (`=*`), so `...xyz==` still matches.
 */
const V = "[^\\s\"'`<>,;&()\\[\\]{}:=]";
/** What may follow a value; an opening bracket may not, so `getPassword()` and `env[...]` fail. */
const END = "=*(?=$|[\\s\"'`<>,;&)\\]}:])";

const PASSWORD_KEYS = "(?:password|passwd|passphrase)";
const CREDENTIAL_KEYS =
  "(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|" +
  "bot[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|" +
  "signing[_-]?secret|webhook[_-]?secret|service[_-]?role[_-]?key|token|secret)";

export const SECRET_RULES: readonly SecretRule[] = Object.freeze([
  {
    // OpenAI (`sk-`, `sk-proj-`), Anthropic (`sk-ant-`), OpenRouter (`sk-or-v1-`) and the like.
    kind: "sk_key",
    pattern: /(?<![A-Za-z0-9_-])sk-(?<value>[A-Za-z0-9_-]{20,})/g,
    accept: (match) => looksLikeSecretValue(group(match, "value"), 20),
  },
  {
    kind: "stripe_key",
    pattern: /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_(?<value>[A-Za-z0-9]{16,})/g,
    accept: (match) => looksLikeSecretValue(group(match, "value"), 16),
  },
  {
    // Classic, OAuth, user-to-server, server-to-server and refresh tokens, and fine-grained PATs.
    kind: "github_token",
    pattern: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
  },
  {
    // Bot, user, app, refresh, session and config tokens; `xoxo` (hugs and kisses) is not one.
    kind: "slack_token",
    pattern: /(?<![A-Za-z0-9_-])(?:xox[abeprs]|xapp)-(?<value>[A-Za-z0-9-]{10,})/g,
    accept: (match) => /\d/.test(group(match, "value")),
  },
  {
    kind: "slack_token",
    pattern: /hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/g,
  },
  {
    // Long-term and temporary access key ids. Case-sensitive: a lowercase run is not one.
    kind: "aws_access_key_id",
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  },
  {
    // API keys, OAuth access tokens and OAuth client secrets.
    kind: "google_credential",
    pattern:
      /(?<![A-Za-z0-9_-])(?:AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,})/g,
  },
  {
    // OAuth refresh tokens (`1//0` then the token).
    kind: "google_credential",
    pattern: /(?<![A-Za-z0-9_/-])1\/\/0(?<value>[0-9A-Za-z_-]{30,})/g,
    accept: (match) => looksLikeSecretValue(group(match, "value"), 30),
  },
  {
    kind: "supabase_secret_key",
    pattern: /(?<![A-Za-z0-9_-])sb_secret_[A-Za-z0-9_-]{20,}/g,
  },
  {
    kind: "telegram_bot_token",
    pattern: /(?<![A-Za-z0-9:_-])\d{8,10}:(?<value>[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g,
    accept: (match) => {
      const shape = valueShape(group(match, "value"));
      return shape.upper > 0 && shape.lower > 0;
    },
  },
  {
    // Header and payload are base64url JSON objects, so both start `eyJ`; JWS and JWE alike.
    kind: "jwt",
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/g,
  },
  {
    kind: "bearer_token",
    pattern: /(?<![A-Za-z0-9])bearer\s+(?<value>[A-Za-z0-9._~+/-]{16,})=*(?![A-Za-z0-9._~+/=-])/gi,
    accept: (match) => looksLikeSecretValue(group(match, "value"), 16),
  },
  {
    kind: "private_key_block",
    pattern: /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    // 1Password secret references: vault, item and field. `op://<vault>/...` is a template.
    kind: "op_reference",
    pattern: /(?<![A-Za-z0-9])op:\/\/[^\s/"'`<>]{1,128}\/[^\s/"'`<>]{1,256}\/[^\s"'`<>]{1,256}/g,
  },
  {
    // `password=...`, `DB_PASSWORD: '...'`, `"password": "..."`.
    kind: "password_assignment",
    pattern: new RegExp(
      `(?<![A-Za-z0-9])${PASSWORD_KEYS}["']?(?<space>\\s*)(?<sep>[:=])\\s*["']?(?<value>${V}{4,})${END}`,
      "gi",
    ),
    accept: acceptPassword,
  },
  {
    // `--password value` on a command line; `--password --other-flag` is not a value.
    kind: "password_assignment",
    pattern: new RegExp(`--${PASSWORD_KEYS}\\s+["']?(?<value>(?!-)${V}{4,})${END}`, "gi"),
    accept: (match) => {
      const value = group(match, "value");
      return !isPlaceholderValue(value) && !isDottedIdentifier(value);
    },
  },
  {
    // `CLIENT_SECRET=...`, `api_key: ...`, `"access_token": "..."`, with a generated-looking value.
    kind: "credential_assignment",
    pattern: new RegExp(
      `(?<![A-Za-z0-9])${CREDENTIAL_KEYS}["']?\\s*[:=]\\s*["']?(?<value>${V}{12,})${END}`,
      "gi",
    ),
    accept: (match) => {
      const value = group(match, "value");
      return !isDottedIdentifier(value) && looksLikeSecretValue(value, 12);
    },
  },
  {
    // `scheme://user:password@host`. A port before `@` (`host:443@`) and placeholders are not.
    kind: "url_credentials",
    pattern:
      /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,30}:\/\/[^\s:/?#@"'`<>]{1,128}:(?<value>[^\s/?#@"'`<>]{1,256})@(?=[A-Za-z0-9[])/g,
    accept: (match) => {
      const value = group(match, "value");
      return !isPlaceholderValue(value) && !/^\d{1,5}$/.test(value);
    },
  },
] satisfies readonly SecretRule[]);

/** Whether `text` holds a match of `rule` that its `accept` check keeps. */
export function matchesSecretRule(rule: SecretRule, text: string): boolean {
  // matchAll clones the pattern, so the shared rule's lastIndex never moves.
  for (const match of text.matchAll(rule.pattern)) {
    if (rule.accept === undefined || rule.accept(match)) return true;
  }
  return false;
}
