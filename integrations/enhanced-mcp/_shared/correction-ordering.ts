// Vendored from recipes/correction-ordering v1.0.0; keep byte-identical below this line.
/**
 * correction-ordering (OB1 recipe `recipes/correction-ordering`)
 * VERSION: 1.0.0
 *
 * Pure, dependency-free library. Given search results (in ranked order) and the query, it moves a
 * newer thought that corrects an older one ahead of it and labels the older one. Nothing stored
 * changes and nothing is re-scored: it reorders the list it is given and returns labels.
 *
 * Vendoring: this is one plain file with no imports. Copy it next to an Edge Function and import it.
 *
 * What counts as a correction (every rule must hold; see README for the plain-English version):
 * - Query terms: lowercase words of three or more letters, minus stopwords and the question-frame
 *   words count, number, total and amount, deduplicated, at most 12. A candidate matches a term by
 *   whole word under a light English stemmer; a term with CJK letters matches as a substring.
 * - `need` = min(4, max(min(2, n), ceil(0.75 n))) of the n terms. An older thought can be corrected
 *   only when it matches `need` terms; a corrector needs min(2, need).
 * - A corrector carries a cue: `correction`, or a retraction (`retract*`, `disregard`,
 *   `scratch that`, `I misspoke`, `I was wrong`, `not what I/we posted/said/wrote`, `ignore the/my/
 *   that/what`). `corrected` and `correcting` are not cues: they report a correction made elsewhere.
 * - Rules: newer (later time, or same instant and a larger id); entity overlap when both sides carry
 *   entities, otherwise one more shared term; shares a capitalised name word when the older one
 *   writes a query term as one; shares at least min(2, need) terms; states a figure (dates and
 *   clock times are not figures) or retracts; is not an acknowledgement.
 * - Origin: text from outside can never correct the owner's own thought. Anything that is not
 *   explicitly marked "owner" is treated as outside (fail closed).
 * - Order: each thought moves to the earliest position among itself and everything it corrects,
 *   directly or down a chain; ties go newest first. Untouched thoughts keep their relative order.
 * - Label: a corrected thought's `correctedBy` is its newest corrector. After paging, a label must
 *   name a thought on the same page; otherwise the corrected thought is dropped, not shown as current.
 */

export const CORRECTION_ORDERING_VERSION = "1.0.0";

/** Whose text a candidate is. Only an explicit "owner" counts as the owner's; all else is outside. */
export type SupersedeOrigin = "owner" | "outside" | "unknown";

/** One ranked candidate as the ordering step reads it. */
export interface SupersedeCandidate {
  /** A uuid string (any unique string works). */
  readonly id: string;
  /** The text the search returns for it. */
  readonly content: string;
  /** Its occurred instant, epoch milliseconds (NaN reads as the oldest possible). */
  readonly occurredAtMs: number;
  /** Ids of entities the thought is linked to. Optional: omit when entity extraction is not installed. */
  readonly entityIds?: readonly string[];
  /** Who wrote it. Absent or "unknown" is treated as outside (fail closed). */
  readonly origin?: SupersedeOrigin;
}

/**
 * The origin rule: may a thought of origin `n` correct one of origin `older`? The owner's text
 * corrects anything; everything else (outside, unknown or absent) corrects only non-owner text.
 */
export function originMayCorrect(
  n: SupersedeOrigin | undefined,
  older: SupersedeOrigin | undefined,
): boolean {
  return n === "owner" || older !== "owner";
}

/**
 * Convenience: mark a row's origin from its source type. `ownerSources` lists the source types
 * the caller knows are the owner's own writing; every other value (or none) is outside.
 */
export function originFromSource(
  sourceType: string | null | undefined,
  ownerSources: readonly string[],
): SupersedeOrigin {
  return sourceType != null && ownerSources.includes(sourceType) ? "owner" : "outside";
}

/** The whole candidate list reordered, and each corrected id's newest corrector. */
export interface SupersedeResult {
  /** Every candidate id once, in the new order. */
  readonly order: readonly string[];
  /** Corrected id to the id of its newest corrector. */
  readonly correctedBy: ReadonlyMap<string, string>;
}

/** One page of a SupersedeResult after label repair. */
export interface SupersedePage {
  readonly ids: readonly string[];
  /** Only labels that name an id in `ids`. */
  readonly correctedBy: ReadonlyMap<string, string>;
}

export const SUPERSEDE_MAX_TERMS = 12;
export const SUPERSEDE_MIN_TERM_LENGTH = 3;

/** Common English words that never decide a match. */
const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "about above after again against all also and any are aren because been before being below " +
    "between both but can cannot could couldn did didn does doesn doing don down during each few " +
    "for from further had hadn has hasn have haven having her here hers herself him himself his " +
    "how into isn its itself just let more most much many mustn myself nor not now off once only " +
    "other our ours ourselves out over own same shan she should shouldn some such than that the " +
    "their theirs them themselves then there these they this those through too under until very " +
    "was wasn were weren what when where which while who whom why will with won would wouldn you " +
    "your yours yourself yourselves tell know say says please did get got yet ever latest current"
  ).split(" "),
);

/** Question-frame words: asking for "the count" must not exclude the thought stating the figure. */
const FRAME_WORDS: ReadonlySet<string> = new Set(["count", "number", "total", "amount"]);

const TERM = /[\p{L}\p{N}][\p{L}\p{N}'-]+/gu;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'-]*/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** The query's terms, in first-seen order. */
export function queryTerms(query: string): readonly string[] {
  const terms: string[] = [];
  for (const match of query.toLowerCase().matchAll(TERM)) {
    const term = match[0].replace(/['-]+$/u, "");
    if ([...term].length < SUPERSEDE_MIN_TERM_LENGTH) continue;
    if (STOPWORDS.has(term) || FRAME_WORDS.has(term) || terms.includes(term)) continue;
    terms.push(term);
    if (terms.length === SUPERSEDE_MAX_TERMS) break;
  }
  return Object.freeze(terms);
}

/** How many of `n` terms a full match needs: three quarters, both of two, never more than four. */
export function correctionNeed(n: number): number {
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  return Math.min(4, Math.max(Math.min(2, n), Math.ceil(n * 0.75)));
}

const RETRACTION =
  /\b(?:retract(?:s|ed|ing|ion)?|disregard|scratch that|i misspoke|i was wrong|not what (?:i|we) (?:posted|said|wrote)|ignore (?:the|my|that|what))\b/iu;
const CORRECTION_WORD = /\bcorrection\b/iu;

/** A retraction phrase: the cue that counts as content even with no figure. */
export function hasRetraction(text: string): boolean {
  return RETRACTION.test(text);
}

/** `correction` or a retraction phrase; `corrected` and `correcting` are not cues. */
export function hasCorrectionCue(text: string): boolean {
  return CORRECTION_WORD.test(text) || RETRACTION.test(text);
}

const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const NOT_FIGURES: readonly RegExp[] = [
  // ISO dates and instants.
  /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/giu,
  // Slash dates.
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/gu,
  // "14 Oct", "3rd of March 2026" (not "52 may be").
  new RegExp(
    `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b(?!\\s+be\\b)\\.?(?:,?\\s+\\d{4})?`,
    "giu",
  ),
  // "July 1", "Oct. 14th, 2026".
  new RegExp(`\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?`, "giu"),
  // Clock times: "14:30", "9:05:10 pm", "3pm", "3 a.m.".
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\b\.?)?/giu,
  /\b\d{1,2}\s*[ap]\.?m\b\.?/giu,
];
const FIGURE = /\d+(?:[.,]\d+)*/gu;

/** The numbers a text states, dates and clock times removed; `1,200` and `1200` are one figure. */
export function figures(text: string): ReadonlySet<string> {
  let rest = text;
  for (const pattern of NOT_FIGURES) rest = rest.replace(pattern, " ");
  const found = new Set<string>();
  for (const match of rest.matchAll(FIGURE)) {
    let figure = match[0];
    // A comma followed by three digits groups thousands; any other comma or point is a decimal.
    figure = figure.replace(/,(?=\d{3}(?!\d))/gu, "").replace(",", ".");
    found.add(figure.replace(/^0+(?=\d)/u, ""));
  }
  return found;
}

/**
 * The first word of each capitalised name, lowercase: a capitalised word not preceded (across
 * spaces only) by another capitalised word. "Orbix" in "Orbix Home Goods"; not "Example" in "Alice
 * Example".
 */
export function namedWords(text: string): ReadonlySet<string> {
  const names = new Set<string>();
  let previousEnd = -1;
  let previousCapital = false;
  for (const match of text.matchAll(WORD)) {
    const word = match[0];
    const start = match.index ?? 0;
    const capital = /^\p{Lu}/u.test(word);
    const joined = previousEnd >= 0 && /^[ \t]+$/u.test(text.slice(previousEnd, start));
    if (capital && !(joined && previousCapital)) names.add(word.toLowerCase());
    previousCapital = capital;
    previousEnd = start + word.length;
  }
  return names;
}

const SUFFIXES: readonly (readonly [string, string])[] = [
  ["ations", "ate"],
  ["ation", "ate"],
  ["ments", ""],
  ["ment", ""],
  ["ingly", ""],
  ["ings", ""],
  ["ing", ""],
  ["edly", ""],
  ["ied", "y"],
  ["ies", "y"],
  ["als", ""],
  ["al", ""],
  ["ers", ""],
  ["er", ""],
  ["ed", ""],
  ["ly", ""],
];

/** A light English stem: enough that word forms meet and partial words do not. */
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/'s$/u, "").replace(/'+$/u, "");
  if (!/^\p{L}+$/u.test(w) || w.length <= 3) return w;
  if (/(?:ss|us|is)$/u.test(w)) return w;
  if (/(?:sses|xes|zes|ches|shes)$/u.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) w = w.slice(0, -1);
  for (const [suffix, replacement] of SUFFIXES) {
    if (!w.endsWith(suffix)) continue;
    const base = w.slice(0, -suffix.length) + replacement;
    if (base.length < 3) continue;
    w = base;
    if (
      (suffix === "ed" || suffix === "ing" || suffix === "er") &&
      /([b-df-hj-kmnp-rtv-y])\1$/u.test(w)
    )
      w = w.slice(0, -1);
    break;
  }
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function wordStems(text: string): ReadonlySet<string> {
  const stems = new Set<string>();
  for (const match of text.matchAll(WORD)) {
    const word = match[0];
    stems.add(stem(word));
    if (word.includes("-"))
      for (const part of word.split("-")) if (part !== "") stems.add(stem(part));
  }
  return stems;
}

/** The indexes of the terms a text matches. */
export function matchedTerms(text: string, terms: readonly string[]): ReadonlySet<number> {
  const stems = wordStems(text);
  const lower = text.toLowerCase();
  const matched = new Set<number>();
  terms.forEach((term, index) => {
    if (CJK.test(term) ? lower.includes(term) : stems.has(stem(term))) matched.add(index);
  });
  return matched;
}

/** What the rules read of one candidate. */
interface Read {
  readonly index: number;
  readonly id: string;
  readonly at: number;
  readonly words: ReadonlySet<number>;
  readonly names: ReadonlySet<number>;
  readonly figures: ReadonlySet<string>;
  readonly entities: ReadonlySet<string>;
  readonly origin: SupersedeOrigin | undefined;
  readonly cue: boolean;
  readonly retraction: boolean;
}

function readCandidate(
  candidate: SupersedeCandidate,
  index: number,
  terms: readonly string[],
): Read {
  const words = matchedTerms(candidate.content, terms);
  const named = namedWords(candidate.content);
  const names = new Set<number>();
  for (const word of named)
    for (const matched of matchedTerms(word, terms)) if (words.has(matched)) names.add(matched);
  return {
    index,
    id: candidate.id,
    at: Number.isFinite(candidate.occurredAtMs) ? candidate.occurredAtMs : -Infinity,
    words,
    names,
    figures: figures(candidate.content),
    entities: new Set(candidate.entityIds ?? []),
    origin: candidate.origin,
    cue: hasCorrectionCue(candidate.content),
    retraction: hasRetraction(candidate.content),
  };
}

function newer(a: Read, b: Read): boolean {
  return a.at > b.at || (a.at === b.at && a.id > b.id);
}

function overlap<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  let count = 0;
  for (const value of a) if (b.has(value)) count += 1;
  return count;
}

/** The rules: does cue thought `n` correct `older`? `need` is the query's full-match count. */
function corrects(n: Read, older: Read, need: number, termCount: number): boolean {
  // 1. Newer.
  if (!newer(n, older)) return false;
  // 2. Origin, first and always: only the owner corrects the owner's (or an unmarked) thought.
  if (!originMayCorrect(n.origin, older.origin)) return false;
  // 3. Same entity when both sides carry entities; with entities missing on either side, one more
  //    shared query term stands in for the entity check (never more than the query has).
  const bothLinked = n.entities.size > 0 && older.entities.size > 0;
  if (bothLinked && overlap(n.entities, older.entities) === 0) return false;
  const sharedNeeded = Math.min(Math.min(2, need) + (bothLinked ? 0 : 1), termCount);
  // 4. Shares a name word the older one writes.
  if (older.names.size > 0 && overlap(older.names, n.words) === 0) return false;
  // 5. Shares enough matched terms.
  if (overlap(n.words, older.words) < sharedNeeded) return false;
  // 6. States a figure, or retracts.
  if (n.figures.size === 0 && !n.retraction) return false;
  // 7. Not an acknowledgement: adds a figure, unless it states none and the older is no cue thought.
  const adds = [...n.figures].some((figure) => !older.figures.has(figure));
  if (!adds && (n.figures.size > 0 || older.cue)) return false;
  return true;
}

/**
 * Reorder the ranked candidates (given in ranked order) by the corrections among them, for `query`.
 * A query with no usable term, or no correction, returns the order unchanged with no label.
 */
export function supersede(
  candidates: readonly SupersedeCandidate[],
  query: string,
): SupersedeResult {
  const unchanged = (): SupersedeResult =>
    Object.freeze({ order: Object.freeze(candidates.map((c) => c.id)), correctedBy: new Map() });
  const terms = queryTerms(query);
  const need = correctionNeed(terms.length);
  if (need === 0 || candidates.length < 2) return unchanged();
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) return unchanged();
    seen.add(candidate.id);
  }
  const reads = candidates.map((candidate, index) => readCandidate(candidate, index, terms));
  const olders = reads.filter((read) => read.words.size >= need);
  const cues = reads.filter((read) => read.cue && read.words.size >= Math.min(2, need));
  if (olders.length === 0 || cues.length === 0) return unchanged();

  // Who corrects whom, and each corrected id's newest corrector.
  const correctsList = new Map<string, Read[]>();
  const correctedBy = new Map<string, string>();
  for (const older of olders) {
    let newest: Read | undefined;
    for (const n of cues) {
      if (n.id === older.id || !corrects(n, older, need, terms.length)) continue;
      const list = correctsList.get(n.id) ?? [];
      list.push(older);
      correctsList.set(n.id, list);
      if (newest === undefined || newer(n, newest)) newest = n;
    }
    if (newest !== undefined) correctedBy.set(older.id, newest.id);
  }
  if (correctedBy.size === 0) return unchanged();

  // Each thought's position: the earliest ranked index it reaches through what it corrects. Every
  // correction runs from newer to older, so the walk ends.
  const position = new Map<string, number>();
  const reach = (read: Read): number => {
    const known = position.get(read.id);
    if (known !== undefined) return known;
    let earliest = read.index;
    for (const older of correctsList.get(read.id) ?? [])
      earliest = Math.min(earliest, reach(older));
    position.set(read.id, earliest);
    return earliest;
  };
  const ordered = [...reads].sort((a, b) => {
    const byPosition = reach(a) - reach(b);
    if (byPosition !== 0) return byPosition;
    // Tied on a position: newest first (a corrector is always newer than what it corrects).
    return newer(a, b) ? -1 : newer(b, a) ? 1 : a.index - b.index;
  });
  return Object.freeze({
    order: Object.freeze(ordered.map((read) => read.id)),
    correctedBy,
  });
}

/**
 * The page `[offset, offset + limit)` of a result, labels repaired: a corrected id stays only when
 * its corrector is a kept id on the same page, else it is dropped rather than shown as current.
 */
export function supersedePage(
  result: SupersedeResult,
  offset: number,
  limit: number,
): SupersedePage {
  const kept: string[] = [];
  const keptSet = new Set<string>();
  const labels = new Map<string, string>();
  for (const id of result.order.slice(offset, offset + limit)) {
    const corrector = result.correctedBy.get(id);
    if (corrector !== undefined) {
      if (!keptSet.has(corrector)) continue;
      labels.set(id, corrector);
    }
    kept.push(id);
    keptSet.add(id);
  }
  return Object.freeze({ ids: Object.freeze(kept), correctedBy: labels });
}

/** The row fields `candidateFromRow` reads (a search result row has these or close to them). */
export interface CandidateRow {
  readonly id: string;
  readonly content: string;
  readonly created_at: string;
  readonly source_type?: string | null;
  readonly entity_ids?: readonly string[];
}

/**
 * Build a candidate from a search result row. `ownerSources` names the source types that are the
 * owner's own writing; any other row is treated as outside text.
 */
export function candidateFromRow(
  row: CandidateRow,
  ownerSources: readonly string[],
): SupersedeCandidate {
  return {
    id: row.id,
    content: row.content,
    occurredAtMs: Date.parse(row.created_at),
    entityIds: row.entity_ids,
    origin: originFromSource(row.source_type, ownerSources),
  };
}
