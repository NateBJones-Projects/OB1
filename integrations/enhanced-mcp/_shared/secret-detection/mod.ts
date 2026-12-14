// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// secret-detection v1.0.0 (recipes/secret-detection in OB1)
//
// Public surface of the secret detector and redactor. Pure, synchronous and local: no network,
// filesystem, clock or randomness, and no dependencies. To use it from an Edge Function, copy every
// `.ts` file in this folder except `tests/` into the function's `_shared/` folder, keeping this
// header so the copy names its source and version.
//
// - `detectSecretPatterns` answers a closed verdict (`clear` or `hold` with kinds), never the text.
// - `redactEnvelope` replaces each value with `⟦redacted:<kind>#<n>⟧` and counts kinds.
// - `classifySensitivity` maps literal rules onto the three tiers, the highest winning.

/** The library version; bump it with any change to a rule, a kind or the public surface. */
export const SECRET_DETECTION_VERSION = "1.0.0";

export {
  detectSecretPatterns,
  holdsSecretPattern,
  SECRET_DETECTOR_VERSION,
  SECRET_SCAN_MAX_CHARS,
} from "./detector.ts";
export {
  containsRedactableSecret,
  redactedKindsIn,
  redactEnvelope,
  SECRET_REDACTION_MAX_CHARS,
  SECRET_REDACTION_VERSION,
  SecretRedactionError,
} from "./redact.ts";
export { classifySensitivity, maxSensitivityTier } from "./classify.ts";
export {
  REDACTION_KINDS,
  type RedactedEnvelope,
  type RedactionCount,
  type RedactionKind,
  SECRET_MATCH_KINDS,
  SECRET_PATTERN_KINDS,
  SECRET_PATTERN_REASON,
  type SecretMatchKind,
  type SecretPatternKind,
  type SecretPatternVerdict,
  SENSITIVITY_TIERS,
  type SensitivityRule,
  type SensitivityTier,
  SHAPE_REDACTION_KINDS,
} from "./types.ts";
