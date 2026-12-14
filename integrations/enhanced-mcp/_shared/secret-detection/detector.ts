// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// The secret-pattern detector.
//
// Pure and local: it reads only its argument, imports only its sibling modules, and has no network,
// filesystem, clock or randomness (tests/guarantees.test.ts checks the import graph). Callers run
// it before any write or model-provider call and hold on `outcome: "hold"`.
//
// The verdict is closed: the reason `secret_pattern`, kinds from a fixed list and the detector
// version. It never carries the matched text, an offset, a length or a digest, so a caller can log,
// store or return it without leaking the value it found. It never throws: anything it cannot scan
// (not a string, or longer than SECRET_SCAN_MAX_CHARS) is held, never passed on unread.

import { matchesSecretRule, SECRET_RULES } from "./rules.ts";
import {
  SECRET_PATTERN_KINDS,
  SECRET_PATTERN_REASON,
  type SecretPatternKind,
  type SecretPatternVerdict,
} from "./types.ts";

/** Changes whenever a rule changes, so a stored verdict says which rules produced it. */
export const SECRET_DETECTOR_VERSION = "secret-patterns-v1";

/**
 * The most text one verdict scans, summed across every text it is given. A captured thought or a
 * mail body is far smaller than this; past it the input is held as `over_scan_limit`.
 */
export const SECRET_SCAN_MAX_CHARS = 4 * 1024 * 1024;

const CLEAR: SecretPatternVerdict = Object.freeze({
  outcome: "clear",
  reason: null,
  kinds: Object.freeze([]) as readonly [],
  detectorVersion: SECRET_DETECTOR_VERSION,
});

function hold(found: ReadonlySet<SecretPatternKind>): SecretPatternVerdict {
  return Object.freeze({
    outcome: "hold",
    reason: SECRET_PATTERN_REASON,
    kinds: Object.freeze(SECRET_PATTERN_KINDS.filter((kind) => found.has(kind))),
    detectorVersion: SECRET_DETECTOR_VERSION,
  });
}

const failClosed = (kind: "unscannable" | "over_scan_limit") => hold(new Set([kind]));

/**
 * Scans one text, or several (a subject and a body, a capture and its caller metadata), and
 * answers one verdict for all of them. Every rule that matches anywhere adds its kind.
 */
export function detectSecretPatterns(input: string | readonly string[]): SecretPatternVerdict {
  try {
    const texts: readonly unknown[] = typeof input === "string" ? [input] : input;
    if (!Array.isArray(texts)) return failClosed("unscannable");
    let total = 0;
    for (const text of texts) {
      if (typeof text !== "string") return failClosed("unscannable");
      total += text.length;
    }
    if (total > SECRET_SCAN_MAX_CHARS) return failClosed("over_scan_limit");
    const found = new Set<SecretPatternKind>();
    for (const rule of SECRET_RULES) {
      if (found.has(rule.kind)) continue;
      for (const text of texts as readonly string[]) {
        if (matchesSecretRule(rule, text)) {
          found.add(rule.kind);
          break;
        }
      }
    }
    return found.size === 0 ? CLEAR : hold(found);
  } catch {
    // A failure inside a rule is never a pass; the error itself is dropped, because a RegExp or
    // accept error could describe the input.
    return failClosed("unscannable");
  }
}

/** Shorthand for callers that only branch: true when the verdict is a hold. */
export function holdsSecretPattern(input: string | readonly string[]): boolean {
  return detectSecretPatterns(input).outcome === "hold";
}
