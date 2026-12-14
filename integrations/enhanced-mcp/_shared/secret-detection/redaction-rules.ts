// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// The redaction catalogue's rule table. Each rule answers spans (start, end, kind) of one text,
// never the text, and redact.ts replaces each span with its placeholder.
//
// No rule fires on a bare number: a digit-only kind needs its context word, and a checksum where
// one exists (Luhn, ABA, IBAN mod-97) is required as well, never instead. A kind with
// a fixed shape (keys, tokens, PEM blocks) needs neither. A context word is looked for inside a
// bounded window beside the value, so every rule stays linear: a candidate is found by one regular
// expression whose quantifiers are bounded or on one character class, and its checks read a window
// of at most a few hundred characters.

import {
  hasCardPrefix,
  ibanLength,
  passesAbaChecksum,
  passesIbanMod97,
  passesLuhn,
} from "./checks.ts";
import { isPlaceholderValue, SECRET_RULES } from "./rules.ts";
import type { RedactionKind } from "./types.ts";

/** One value to remove: `text.slice(start, end)` is replaced by the kind's placeholder. */
export interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: RedactionKind;
}

/** What earlier rules found in the same text, queried in logarithmic time. */
export interface FoundSpans {
  /** Whether any span found so far overlaps `[start, end)`. */
  overlaps(start: number, end: number): boolean;
  /** Whether a card number found so far lies within `distance` characters of `[start, end)`. */
  cardNear(start: number, end: number, distance: number): boolean;
}

export interface RedactionRule {
  readonly kind: RedactionKind;
  /** Spans in `text`, in increasing start order or any order; `found` is what earlier rules found. */
  readonly find: (text: string, found: FoundSpans) => readonly RedactionSpan[];
}

/**
 * An interval index over spans: sorted starts and a running maximum of ends, so "does anything
 * overlap this range" is one binary search. Rebuilt once per rule, never per candidate, which keeps
 * a text of a million near misses linear in the number of candidates.
 */
export class SpanIndex {
  private readonly starts: number[];
  private readonly maxEnds: number[];

  constructor(spans: readonly RedactionSpan[]) {
    const sorted = [...spans].sort((a, b) => a.start - b.start);
    this.starts = sorted.map((item) => item.start);
    this.maxEnds = [];
    let max = Number.NEGATIVE_INFINITY;
    for (const item of sorted) {
      max = Math.max(max, item.end);
      this.maxEnds.push(max);
    }
  }

  /** Whether a span with `span.start < end` has `span.end > start` (`touch`: `>=` and `<=`). */
  hits(start: number, end: number, touch = false): boolean {
    let low = 0;
    let high = this.starts.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const value = this.starts[mid] ?? 0;
      if (touch ? value <= end : value < end) low = mid + 1;
      else high = mid;
    }
    const max = this.maxEnds[low - 1];
    return max !== undefined && (touch ? max >= start : max > start);
  }
}

const span = (start: number, end: number, kind: RedactionKind): RedactionSpan => ({
  start,
  end,
  kind,
});

/** Whether `re` matches within `before` characters ahead of the value or `after` past it. */
function near(
  text: string,
  start: number,
  end: number,
  re: RegExp,
  before: number,
  after: number,
): boolean {
  if (before > 0 && re.test(text.slice(Math.max(0, start - before), start))) return true;
  return after > 0 && re.test(text.slice(end, end + after));
}

/** The start and end of a named group, from a regular expression with the `d` flag. */
function groupRange(match: RegExpMatchArray, name: string): readonly [number, number] | undefined {
  const range = match.indices?.groups?.[name];
  return range === undefined ? undefined : [range[0], range[1]];
}

// ---------------------------------------------------------------------------------------------
// Keys and tokens: the detector's shapes, redacted whole.

const DETECTOR_KEY_KINDS: ReadonlySet<string> = new Set([
  "sk_key",
  "stripe_key",
  "github_token",
  "slack_token",
  "aws_access_key_id",
  "google_credential",
  "supabase_secret_key",
  "telegram_bot_token",
  "jwt",
  "bearer_token",
]);

const JWT_TAIL = /(?:\.[A-Za-z0-9_-]*){0,3}/y;

const keyRules: readonly RedactionRule[] = SECRET_RULES.filter((rule) =>
  DETECTOR_KEY_KINDS.has(rule.kind),
).map((rule) => {
  const pattern = new RegExp(rule.pattern.source, `${rule.pattern.flags}d`);
  const kind = rule.kind as RedactionKind;
  return {
    kind,
    find(text) {
      const spans: RedactionSpan[] = [];
      for (const match of text.matchAll(pattern)) {
        if (rule.accept !== undefined && !rule.accept(match)) continue;
        const start = match.index ?? 0;
        let end = start + match[0].length;
        if (kind === "jwt") {
          // The detector matches the header and payload; the signature (and a JWE's further parts) goes too.
          JWT_TAIL.lastIndex = end;
          end += JWT_TAIL.exec(text)?.[0].length ?? 0;
        }
        // `Bearer <token>`: the scheme word stays, so the header still reads.
        const value = kind === "bearer_token" ? groupRange(match, "value") : undefined;
        spans.push(span(value === undefined ? start : value[0], end, kind));
      }
      return spans;
    },
  } satisfies RedactionRule;
});

const PEM_BEGIN = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g;

/** A private key block from BEGIN through END; with no END, to the end of the text. */
const privateKeyRule: RedactionRule = {
  kind: "private_key_block",
  find(text) {
    const spans: RedactionSpan[] = [];
    PEM_BEGIN.lastIndex = 0;
    let begin = PEM_BEGIN.exec(text);
    while (begin !== null) {
      PEM_END.lastIndex = begin.index + begin[0].length;
      const end = PEM_END.exec(text);
      const stop = end === null ? text.length : end.index + end[0].length;
      spans.push(span(begin.index, stop, "private_key_block"));
      PEM_BEGIN.lastIndex = stop;
      begin = end === null ? null : PEM_BEGIN.exec(text);
    }
    return spans;
  },
};

/** `scheme://user:password@host`: the userinfo only, so the host and path survive. */
const URL_CREDENTIALS =
  /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,30}:\/\/(?<value>[^\s:/?#@"'`<>]{1,128}:(?<password>[^\s/?#@"'`<>]{1,256}))@(?=[A-Za-z0-9[])/dg;

const urlCredentialsRule: RedactionRule = {
  kind: "url_credentials",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(URL_CREDENTIALS)) {
      const password = match.groups?.password ?? "";
      if (isPlaceholderValue(password) || /^\d{1,5}$/.test(password)) continue;
      const value = groupRange(match, "value");
      if (value !== undefined) spans.push(span(value[0], value[1], "url_credentials"));
    }
    return spans;
  },
};

// ---------------------------------------------------------------------------------------------
// Passwords and credentials: a label, a separator, then the whole value.

const LABEL =
  /(?<![A-Za-z0-9])(?:[A-Za-z0-9]{1,24}[_.-]){0,3}(?<label>pass[_ -]?phrase|password|passwd|pwd|(?:api|access|secret|private|signing|role|master|encryption)[_ -]?key|client[_ -]?secret|secret|token|credentials?)(?![A-Za-z0-9])["']?(?<before>[ \t]*)(?<sep>=>|:|=)(?<after>[ \t]*)/dgi;

const CLI_PASSWORD = /(?<![A-Za-z0-9-])--(?<label>password|passwd|passphrase)[ \t]+(?!-)/dgi;

/**
 * Characters that end an unquoted value written `key: value`: the line, or a closing delimiter
 * whose opener precedes the label.
 */
const LOOSE_END = /[\n\r)\]}"'`<>]/;
/** A tight `key=value` (an env file, a query string) also ends at whitespace and list separators. */
const TIGHT_END = /[\s)\]}"'`<>&;,]/;
/** The longest value a label rule takes; a longer one is cut there and the rest kept. */
const MAX_VALUE = 512;
const CLOSER: Readonly<Record<string, string>> = Object.freeze({ "(": ")", "[": "]", "{": "}" });

/**
 * Where an unquoted value starting at `from` ends. A bracket opened inside the value belongs to it
 * up to its matching closer, quotes and separators included (`cfg["x"]`, `ab(cd!2)`), so a closer
 * ends the value only when its opener precedes the label; an opener never closed takes the value
 * to the line end (or the tight form's next whitespace), so it is redacted whole, never cut at the
 * bracket. A loose value also ends at a semicolon before a space outside any bracket
 * (`password: hunter22; door 4B`), so the clause after it cannot join the value.
 */
function unquotedEnd(text: string, from: number, tight: boolean): number {
  const ends = tight ? TIGHT_END : LOOSE_END;
  const limit = Math.min(text.length, from + MAX_VALUE);
  const open: string[] = [];
  let i = from;
  for (; i < limit; i++) {
    const char = text[i] ?? "";
    if (char === "\n" || char === "\r") break;
    const closer = CLOSER[char];
    if (closer !== undefined) {
      open.push(closer);
      continue;
    }
    if (open.length > 0) {
      if (char === open[open.length - 1]) open.pop();
      else if (tight && /\s/.test(char)) break;
      continue;
    }
    if (ends.test(char)) break;
    if (!tight && char === ";" && /\s/.test(text[i + 1] ?? "")) break;
  }
  return i;
}

function labelKind(label: string): RedactionKind {
  const lower = label.toLowerCase().replace(/[_ -]/g, "");
  if (lower === "password" || lower === "passwd" || lower === "pwd") return "password_assignment";
  if (lower === "passphrase") return "passphrase";
  return "credential_assignment";
}

/** `[start, end)` of the value at `from`, quoted or not, or undefined when there is none. */
function valueRange(
  text: string,
  from: number,
  tight: boolean,
): readonly [start: number, end: number, quoted: boolean] {
  const quote = text[from];
  if (quote === '"' || quote === "'" || quote === "`") {
    const limit = Math.min(text.length, from + 1 + MAX_VALUE);
    for (let i = from + 1; i < limit; i++) {
      const char = text[i];
      if (char === "\n") break;
      if (char === quote) return [from + 1, i, true];
    }
  }
  let stop = unquotedEnd(text, from, tight);
  // Trailing spaces and list punctuation are not part of the value.
  while (stop > from && /[\s,;]/.test(text[stop - 1] ?? "")) stop--;
  return [from, stop, false];
}

/** Function words that mark an unquoted multi-word value as a sentence about a secret. */
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be been but by do for from has have if in into is it its never no not " +
    "of on or our see so than that the their then there these this through to use was we were " +
    "when where which while will with you your"
  ).split(" "),
);

/**
 * `password: see the vault`, `Password: rotate monthly and never reuse one`: an unquoted value of
 * three or more words, at least two and at least 30% of them function words, is prose about a
 * secret, not a passphrase (a written passphrase is quoted, or carries few function words).
 */
function isProse(value: string): boolean {
  const tokens = value
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  // A word with a digit or a symbol inside it (`Tr0ub4dor&3`) is a value, whatever surrounds it.
  if (tokens.some((token) => !/^[a-z']+[.,;:!?]?$/.test(token))) return false;
  const words = tokens.map((token) => token.replace(/[.,;:!?]$/, ""));
  if (words.length < 3) return false;
  const function_ = words.filter((word) => FUNCTION_WORDS.has(word)).length;
  return function_ >= 2 && function_ / words.length >= 0.3;
}

/** The index just past the bracket group opening at `at`, or -1 when it is unbalanced. */
function groupEnd(value: string, at: number): number {
  const open: string[] = [];
  for (let i = at; i < value.length; i++) {
    const char = value[i] ?? "";
    const closer = CLOSER[char];
    if (closer !== undefined) open.push(closer);
    else if (char === ")" || char === "]" || char === "}") {
      if (char !== open.pop()) return -1;
      if (open.length === 0) return i + 1;
    }
  }
  return -1;
}

/** A type annotation's default after the groups (`password: Optional[str] = None`). */
const DEFAULT_TAIL = /^\s*=\s*([A-Za-z_$][\w$.]*)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*/;

/**
 * Whether an identifier reads as a name rather than a password: a digit followed by a letter
 * (`Tr0ub4dor`, `Qz8m`) is password-shaped; a trailing digit (`int32`, `argv2`) is not.
 */
function isNameLike(identifier: string): boolean {
  return !/\d[A-Za-z]/.test(identifier);
}

/**
 * Parses one code item at `at`: a quoted string, or a name-like identifier path optionally
 * followed by `(...)` / `[...]` / `<...>` groups whose contents are empty or comma lists of items
 * (`getPassword(user)`, `cfg["x"]`, `Optional[str]`, `Array<string>`). Returns the index past it
 * and how many groups it carried, or undefined when the text there is not code-shaped: digits
 * (`Deploy(2024)`, `[7]`), separators such as `;`, or a password-shaped identifier.
 */
function codeItem(value: string, at: number): { end: number; groups: number } | undefined {
  const quote = value[at];
  if (quote === '"' || quote === "'") {
    const close = value.indexOf(quote, at + 1);
    return close < 0 ? undefined : { end: close + 1, groups: 0 };
  }
  let i = at;
  for (;;) {
    const name = IDENTIFIER.exec(value.slice(i));
    if (name === null || !isNameLike(name[0])) return undefined;
    i += name[0].length;
    if (value[i] !== ".") break;
    i++;
  }
  let groups = 0;
  while (value[i] === "(" || value[i] === "[" || value[i] === "<") {
    const closer = value[i] === "(" ? ")" : value[i] === "[" ? "]" : ">";
    i++;
    while (value[i] === " ") i++;
    if (value[i] !== closer) {
      for (;;) {
        const item = codeItem(value, i);
        if (item === undefined) return undefined;
        i = item.end;
        while (value[i] === " ") i++;
        if (value[i] !== ",") break;
        i++;
        while (value[i] === " ") i++;
      }
      if (value[i] !== closer) return undefined;
    }
    i++;
    groups++;
  }
  return { end: i, groups };
}

/**
 * Whether an unquoted value is code: a name-like identifier, optionally
 * dotted, followed by `(...)` or `[...]` groups to its end whose contents look like code (empty, a
 * quoted string, an identifier, a type expression, or a comma list of those; a type's `= None`
 * default may follow), or a bare `{...}` or `[...]` literal containing a quote or a colon. A
 * bracket alone does not make a value code: `ab(cd!2`, `{hunter22}`, `Deploy(2024)`,
 * `Tr0ub4dor[7]` and `Qz8m(x;y)` are values.
 */
function isCode(value: string): boolean {
  const first = value[0];
  if (first === "{" || first === "[")
    return groupEnd(value, 0) === value.length && /["':]/.test(value);
  const item = codeItem(value, 0);
  if (item === undefined || item.groups === 0) return false;
  if (item.end === value.length) return true;
  const tail = DEFAULT_TAIL.exec(value.slice(item.end));
  return tail !== null && isNameLike(tail[1] ?? "");
}

/**
 * Whether a labelled value is a value rather than a placeholder, a type or a code expression:
 * `password: string`, `token: <token>`, `secret = config.secret`, `key = getKey()`, a path. A
 * quoted value is never code.
 */
function isLabelledValue(value: string, quoted: boolean): boolean {
  if (value.length < 4 || isPlaceholderPart(value)) return false;
  if (!quoted && isProse(value)) return false;
  if (!quoted && isCode(value)) return false;
  if (!quoted && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
  if (/^(?:~|\.{1,2})?\/|^[A-Za-z]:\\/.test(value)) return false;
  return !value.split(/[\s|]+/).every((part) => part.length === 0 || isPlaceholderPart(part));
}

/** Words a bracketed template is written in (`[your password]`, `(redacted)`, `(api key here)`). */
const TEMPLATE_WORDS: ReadonlySet<string> = new Set(
  (
    "a an the your my some our password passwd pwd passphrase pass token secret key api access " +
    "auth client value here redacted hidden removed omitted masked none null empty placeholder " +
    "example changeme see vault"
  ).split(" "),
);

/**
 * The detector's placeholder test, except that an opening bracket alone does not make a
 * placeholder: `{password}` / `{...}` letter runs and `<...>` / `${...}` markers stay templates, and a `(...)` or `[...]` group is a template only when written in template words
 * (`[your password]`, `(redacted)`); `(Blackcat)`, `{hunter22}` and `[Bl4ck-cat]` are values.
 */
function isPlaceholderPart(part: string): boolean {
  if (!/^[([{]/.test(part)) return isPlaceholderValue(part);
  if (groupEnd(part, 0) === part.length) {
    const inner = part.slice(1, -1);
    if (/^[A-Za-z_ -]*$/.test(inner)) {
      if (part[0] === "{") return true;
      return inner
        .toLowerCase()
        .split(/[\s_-]+/)
        .every((word) => word.length === 0 || TEMPLATE_WORDS.has(word) || isPlaceholderValue(word));
    }
  }
  const bare = part.replace(/^[([{]+/, "");
  return bare.length === 0 || isPlaceholderValue(bare);
}

const passwordRule: RedactionRule = {
  kind: "password_assignment",
  find(text) {
    const spans: RedactionSpan[] = [];
    // A label inside a value already taken is part of that value; skipping it keeps a text of
    // repeated labels linear instead of re-reading each value once per label inside it.
    let taken = -1;
    for (const match of text.matchAll(LABEL)) {
      if ((match.index ?? 0) < taken) continue;
      const groups = match.groups ?? {};
      const from = (match.index ?? 0) + match[0].length;
      const tight = groups.sep === "=" && groups.before === "" && groups.after === "";
      const [start, end, quoted] = valueRange(text, from, tight);
      if (isLabelledValue(text.slice(start, end), quoted)) {
        spans.push(span(start, end, labelKind(groups.label ?? "")));
        taken = end;
      }
    }
    for (const match of text.matchAll(CLI_PASSWORD)) {
      const from = (match.index ?? 0) + match[0].length;
      const [start, end, quoted] = valueRange(text, from, true);
      if (isLabelledValue(text.slice(start, end), quoted))
        spans.push(span(start, end, labelKind(match.groups?.label ?? "")));
    }
    return spans;
  },
};

// ---------------------------------------------------------------------------------------------
// Government identifiers.

const SSN_SHAPE =
  /(?<![\w#./:-])(?<area>\d{3})(?<sep>[- ]?)(?<group>\d{2})\k<sep>(?<serial>\d{4})(?![\w/:-]|[.,]\d)/g;
const SSN_CONTEXT = /\b(?:ssn|ss#|itin|social security|taxpayer)|\bTIN\b/i;

function itinGroup(group: number): boolean {
  return (
    (group >= 50 && group <= 65) ||
    (group >= 70 && group <= 88) ||
    (group >= 90 && group <= 92) ||
    (group >= 94 && group <= 99)
  );
}

const ssnRule: RedactionRule = {
  kind: "ssn",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(SSN_SHAPE)) {
      const { area = "", group = "", serial = "" } = match.groups ?? {};
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!near(text, start, end, SSN_CONTEXT, 40, 40)) continue;
      const groupNumber = Number(group);
      if (serial === "0000" || group === "00") continue;
      if (area.startsWith("9")) {
        if (itinGroup(groupNumber)) spans.push(span(start, end, "itin"));
      } else if (area !== "000" && area !== "666") spans.push(span(start, end, "ssn"));
    }
    return spans;
  },
};

// ---------------------------------------------------------------------------------------------
// Payment cards.

const CARD_SHAPE =
  /(?<![\w#$.,/:-])(?:\d{13,19}|\d{4}(?<s1>[ -])\d{4}\k<s1>\d{4}\k<s1>\d{1,4}(?:\k<s1>\d{1,4})?|\d{4}(?<s2>[ -])\d{6}\k<s2>\d{4,5})(?![\w/:-]|[.,]\d)/g;

/**
 * 13 to 19 digits that pass Luhn at a major industry prefix. A contiguous run of 17 to 19 digits
 * also needs a card word within 60 characters, because snowflake and epoch-nanosecond ids that
 * long pass Luhn and a Visa prefix about one time in 25 and 19-digit cards are rare.
 */
const cardRule: RedactionRule = {
  kind: "card_number",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(CARD_SHAPE)) {
      const digits = match[0].replace(/[ -]/g, "");
      if (digits.length < 13 || digits.length > 19) continue;
      if (!hasCardPrefix(digits) || !passesLuhn(digits)) continue;
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (
        digits.length > 16 &&
        digits === match[0] &&
        !near(text, start, end, CARD_CONTEXT, 60, 60)
      )
        continue;
      spans.push(span(start, end, "card_number"));
    }
    return spans;
  },
};

const CARD_CONTEXT =
  /\b(?:card|cvv2?|cvc2?|csc|security code|visa|mastercard|master card|amex|american express|discover|expiry|expires|expiration|exp|valid thru)\b|⟦redacted:card_number#/i;
const CVV_SHAPE = /(?<![\w#$€£.,/:-])\d{3,4}(?![\w/:%-]|[.,]\d)/g;
const EXPIRY_SHAPE = /(?<![\w#.,/:-])(?:0[1-9]|1[0-2]) ?\/ ?(?:20\d{2}|\d{2})(?![\w/:-]|[.,]\d)/g;

/** Within 60 characters of a card word, a card number this text holds, or a redacted one. */
function nearCard(text: string, start: number, end: number, found: FoundSpans) {
  return near(text, start, end, CARD_CONTEXT, 60, 60) || found.cardNear(start, end, 60);
}

function cardNeighbourRule(kind: "card_cvv" | "card_expiry", shape: RegExp): RedactionRule {
  return {
    kind,
    find(text, found) {
      const spans: RedactionSpan[] = [];
      for (const match of text.matchAll(shape)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (found.overlaps(start, end)) continue;
        if (nearCard(text, start, end, found)) spans.push(span(start, end, kind));
      }
      return spans;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Bank.

const ABA_CONTEXT = /\b(?:routing|aba|rtn)\b/i;
const ACCOUNT_CONTEXT = /\b(?:account|acct|a\/c|ach|wire|routing)\b/i;
const NINE_DIGITS = /(?<![\w#.,/:-])\d{9}(?![\w/:-]|[.,]\d)/g;
const ACCOUNT_SHAPE = /(?<![\w#.,/:-])\d{6,17}(?![\w/:-]|[.,]\d)/g;

const abaRule: RedactionRule = {
  kind: "aba_routing",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(NINE_DIGITS)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (passesAbaChecksum(match[0]) && near(text, start, end, ABA_CONTEXT, 40, 40))
        spans.push(span(start, end, "aba_routing"));
    }
    return spans;
  },
};

/** A number its own label names as something else: `commit 85364003`, `order 4821937`. */
const NAMED_OTHERWISE =
  /\b(?:commit|sha|rev(?:ision)?|build|version|order|invoice|ticket|issue|tracking)\s*#?\s*$/i;

function namedOtherwise(text: string, start: number): boolean {
  return NAMED_OTHERWISE.test(text.slice(Math.max(0, start - 16), start));
}

const bankAccountRule: RedactionRule = {
  kind: "bank_account",
  find(text, found) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(ACCOUNT_SHAPE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (found.overlaps(start, end) || namedOtherwise(text, start)) continue;
      if (near(text, start, end, ACCOUNT_CONTEXT, 40, 40))
        spans.push(span(start, end, "bank_account"));
    }
    return spans;
  },
};

const IBAN_START = /(?<![A-Za-z0-9])(?<country>[A-Z]{2})\d{2}(?=[ ]?[A-Z0-9])/g;

/** An IBAN at its country's registered length, in groups of four or compact, passing mod-97. */
const ibanRule: RedactionRule = {
  kind: "iban",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(IBAN_START)) {
      const length = ibanLength(match.groups?.country ?? "");
      if (length === 0) continue;
      const start = match.index ?? 0;
      let compact = match[0];
      let i = start + match[0].length;
      while (compact.length < length && i < text.length) {
        const char = text[i] ?? "";
        if (char === " " && /[A-Z0-9]/.test(text[i + 1] ?? "")) {
          i++;
          continue;
        }
        if (!/[A-Z0-9]/.test(char)) break;
        compact += char;
        i++;
      }
      if (compact.length !== length || /[A-Za-z0-9]/.test(text[i] ?? "")) continue;
      if (passesIbanMod97(compact)) spans.push(span(start, i, "iban"));
    }
    return spans;
  },
};

const BIC_SHAPE = /(?<![A-Za-z0-9-])[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?(?![A-Za-z0-9-])/g;
const BIC_CONTEXT = /\b(?:swift|bic)\b/i;

const bicRule: RedactionRule = {
  kind: "swift_bic",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(BIC_SHAPE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (/^(?:SWIFT|BIC)/.test(match[0])) continue;
      if (near(text, start, end, BIC_CONTEXT, 40, 40)) spans.push(span(start, end, "swift_bic"));
    }
    return spans;
  },
};

// ---------------------------------------------------------------------------------------------
// Identity documents: each needs its context word within 40 characters and its format.

function countOf(value: string, re: RegExp): number {
  return value.match(re)?.length ?? 0;
}

function documentRule(
  kind: RedactionKind,
  shape: RegExp,
  context: RegExp,
  accept: (value: string) => boolean = () => true,
): RedactionRule {
  return {
    kind,
    find(text) {
      const spans: RedactionSpan[] = [];
      for (const match of text.matchAll(shape)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (accept(match[0]) && near(text, start, end, context, 40, 40))
          spans.push(span(start, end, kind));
      }
      return spans;
    },
  };
}

// `(?<![A-Za-z0-9-])` and `(?![A-Za-z0-9-])` keep every document shape out of a UUID's or a
// hash's hyphen-separated groups.
const driversLicenseRule = documentRule(
  "drivers_license",
  /(?<![A-Za-z0-9-])[A-Z0-9][A-Z0-9-]{3,13}[A-Z0-9](?![A-Za-z0-9-])/g,
  /\bdriver'?s?'?\s+licen[cs]e|\bdriving\s+licen[cs]e|\bDLN?\b|\bDL#|\bstate\s+ID\b|\blicen[cs]e\s*(?:no\b|num(?:ber)?\b|#)/i,
  (value) => countOf(value, /\d/g) >= 5 && countOf(value, /[A-Z]/g) <= 3,
);

const passportRule = documentRule(
  "passport_number",
  /(?<![A-Za-z0-9-])[A-Z0-9]{6,9}(?![A-Za-z0-9-])/g,
  /\bpassport\b/i,
  (value) => countOf(value, /\d/g) >= 5 && countOf(value, /[A-Z]/g) <= 2,
);

const aNumberRule = documentRule(
  "a_number",
  /(?<![A-Za-z0-9-])A[- ]?(?:\d{8,9}|\d{3}[- ]\d{3}[- ]\d{2,3})(?![A-Za-z0-9-])/g,
  /\bA-?\s?(?:number|no\b)|\bA#|\balien\b|\buscis\b|\bgreen\s+card\b/i,
);

// Medicare Beneficiary Identifier: C A AN N A AN N A A N N, letters without S, L, O, I, B, Z.
const MBI_LETTER = "[AC-HJKMNP-RT-Y]";
const medicareRule = documentRule(
  "medicare_mbi",
  new RegExp(
    `(?<![A-Za-z0-9-])[1-9]${MBI_LETTER}[0-9AC-HJKMNP-RT-Y]\\d-?${MBI_LETTER}[0-9AC-HJKMNP-RT-Y]\\d-?${MBI_LETTER}{2}\\d{2}(?![A-Za-z0-9-])`,
    "g",
  ),
  /\b(?:medicare|mbi)\b/i,
);

const knownTravelerRule = documentRule(
  "known_traveler",
  /(?<![A-Za-z0-9-])(?:\d{9}|[A-Z]{2}\d{7})(?![A-Za-z0-9-])/g,
  /\b(?:global\s+entry|ktn|known\s+traveler|trusted\s+traveler|passid|tsa\s+pre-?check|nexus|sentri)\b/i,
);

const militaryIdRule = documentRule(
  "military_id",
  /(?<![\w#.,/:-])\d{10}(?![\w/:-]|[.,]\d)/g,
  /\b(?:dod\s+id|edipi|military\s+id|cac)\b/i,
);

// ---------------------------------------------------------------------------------------------
// Codes and answers.

const CODE_SHAPE = /(?<![\w#$€£.,/:-])(?:G-)?(?:\d{4,8}|\d{3}[- ]\d{3})(?![\w/:%-]|[.,]\d)/g;
/** Words that make a nearby number a one-time code wherever it sits within 40 characters. */
const STRONG_CODE_CONTEXT =
  /\b(?:verification|otp|2fa|mfa|two[- ]factor|passcode|one[- ]time|security\s+code|log[- ]?in\s+code|sign[- ]in\s+code|auth(?:entication)?\s+code|confirmation\s+code|access\s+code)\b/i;
/** Plain `code` counts only just before the number (`code: 123456`, `code is 4821`). */
const WEAK_CODE_CONTEXT = /\bcode\b[^\n\d]{0,12}$/i;
/** `zip code 10001`, `error code 5012`, `area code 212`: not one-time codes. */
const NOT_A_CODE =
  /\b(?:zip|postal|post|area|error|status|exit|http|response|return|country|promo|discount|coupon|source|dial|sort|reason|tax|product|item|sku|airport|course)\s+code\b[^\n\d]{0,12}$/i;

const oneTimeCodeRule: RedactionRule = {
  kind: "one_time_code",
  find(text, found) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(CODE_SHAPE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (found.overlaps(start, end) || namedOtherwise(text, start)) continue;
      if (near(text, start, end, STRONG_CODE_CONTEXT, 40, 40)) {
        spans.push(span(start, end, "one_time_code"));
        continue;
      }
      const ahead = text.slice(Math.max(0, start - 24), start);
      if (!WEAK_CODE_CONTEXT.test(ahead) || NOT_A_CODE.test(ahead)) continue;
      // A year after plain `code` (`the code shipped in 2024`) is not a code.
      if (/^(?:19|20)\d{2}$/.test(match[0])) continue;
      spans.push(span(start, end, "one_time_code"));
    }
    return spans;
  },
};

const BACKUP_LABEL = /\b(?:backup|recovery)\s+codes?\b[^\w\n]{0,6}/gi;
const BACKUP_TOKEN =
  /\s{0,4}(?:\d{1,2}[.)]\s+)?(?<token>[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{3,12})?)/y;
const BACKUP_GAP = /[\s,;•*·|-]{1,6}/y;

/** Every code token after a backup or recovery codes label, from the first to the last. */
const backupCodesRule: RedactionRule = {
  kind: "backup_codes",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const label of text.matchAll(BACKUP_LABEL)) {
      let cursor = (label.index ?? 0) + label[0].length;
      let first = -1;
      let last = -1;
      for (let count = 0; count < 32; count++) {
        BACKUP_TOKEN.lastIndex = cursor;
        const token = BACKUP_TOKEN.exec(text);
        const value = token?.groups?.token ?? "";
        if (token === null || !/\d/.test(value)) break;
        const tokenStart = token.index + token[0].length - value.length;
        if (first < 0) first = tokenStart;
        last = token.index + token[0].length;
        cursor = last;
        BACKUP_GAP.lastIndex = cursor;
        const gap = BACKUP_GAP.exec(text);
        if (gap === null) break;
        cursor = gap.index + gap[0].length;
      }
      if (first >= 0) spans.push(span(first, last, "backup_codes"));
    }
    return spans;
  },
};

const PIN_SHAPE =
  /\bPIN\b(?:\s*(?:code|number|no\.?|#))?[ \t]*(?:[:=#-]|\bis\b)?[ \t]*(?<value>\d{4,8})(?![\w/:%-]|[.,]\d)/dgi;

const pinRule: RedactionRule = {
  kind: "pin",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(PIN_SHAPE)) {
      const value = groupRange(match, "value");
      if (value !== undefined) spans.push(span(value[0], value[1], "pin"));
    }
    return spans;
  },
};

/** The common security questions, and the labels that introduce an answer. */
const SECURITY_LABEL =
  /\b(?:(?:secret|security)\s+(?:question\b[^\n]{0,120}?\banswer|answer)|(?:mother'?s\s+)?maiden\s+name|(?:name\s+of\s+(?:your|my)\s+)?first\s+(?:pet|car|school|teacher)(?:'s\s+name)?|childhood\s+(?:best\s+friend|nickname|street)|city\s+(?:where\s+)?(?:you\s+were|i\s+was)\s+born|(?:place|city)\s+of\s+birth|favou?rite\s+(?:teacher|book|movie|food|sports\s+team))\b[^\n:=?]{0,40}\??[ \t]*(?:answer\b)?[ \t]*(?:[:=-]|\bis\b|\bwas\b)[ \t]*/gi;

const securityAnswerRule: RedactionRule = {
  kind: "security_answer",
  find(text) {
    const spans: RedactionSpan[] = [];
    for (const match of text.matchAll(SECURITY_LABEL)) {
      const from = (match.index ?? 0) + match[0].length;
      const [start, end] = valueRange(text, from, false);
      const value = text.slice(start, end).replace(/^["'`]|["'`]$/g, "");
      if (value.length >= 2 && !isPlaceholderValue(value))
        spans.push(span(start, end, "security_answer"));
    }
    return spans;
  },
};

/**
 * The catalogue, in evaluation order: shapes first, then card numbers before the CVV and expiry
 * rules that read them, routing numbers before account numbers. Overlapping spans are merged by
 * redact.ts, so the order decides only which kind a merged span reports when lengths tie.
 */
export const REDACTION_RULES: readonly RedactionRule[] = Object.freeze([
  privateKeyRule,
  ...keyRules,
  urlCredentialsRule,
  passwordRule,
  ssnRule,
  cardRule,
  ibanRule,
  bicRule,
  abaRule,
  medicareRule,
  aNumberRule,
  knownTravelerRule,
  militaryIdRule,
  passportRule,
  driversLicenseRule,
  pinRule,
  backupCodesRule,
  securityAnswerRule,
  cardNeighbourRule("card_cvv", CVV_SHAPE),
  cardNeighbourRule("card_expiry", EXPIRY_SHAPE),
  bankAccountRule,
  oneTimeCodeRule,
]);
