// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// Types for the secret detector and redactor. Every type here is closed: a verdict carries only
// the reason, kinds from the lists below and the detector version, so no matched text, offset or
// digest can reach a verdict, a log line, an error or a model provider by construction.

/** The one reason every hold carries. */
export const SECRET_PATTERN_REASON = "secret_pattern" as const;
export type SecretPatternReason = typeof SECRET_PATTERN_REASON;

/** Token shapes and assignments the detector recognises, in reporting order. */
export const SECRET_MATCH_KINDS = [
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
  "private_key_block",
  "op_reference",
  "password_assignment",
  "credential_assignment",
  "url_credentials",
] as const;

/**
 * Fail-closed kinds: the input could not be scanned (not text, or longer than
 * `SECRET_SCAN_MAX_CHARS`), so it is held rather than passed on unread.
 */
export const SECRET_FAIL_CLOSED_KINDS = ["unscannable", "over_scan_limit"] as const;

export const SECRET_PATTERN_KINDS = [...SECRET_MATCH_KINDS, ...SECRET_FAIL_CLOSED_KINDS] as const;

export type SecretMatchKind = (typeof SECRET_MATCH_KINDS)[number];
export type SecretPatternKind = (typeof SECRET_PATTERN_KINDS)[number];

/**
 * The detector's whole answer. `clear` has no reason and no kinds; `hold` has the reason and at
 * least one kind, unique and in `SECRET_PATTERN_KINDS` order, so equal inputs give equal verdicts.
 */
export type SecretPatternVerdict =
  | {
    readonly outcome: "clear";
    readonly reason: null;
    readonly kinds: readonly [];
    readonly detectorVersion: string;
  }
  | {
    readonly outcome: "hold";
    readonly reason: SecretPatternReason;
    readonly kinds: readonly SecretPatternKind[];
    readonly detectorVersion: string;
  };

/**
 * The redaction catalogue, in reporting order. Every kind names a value that is removed and
 * replaced by its placeholder; `op_reference` is not one (a password-manager pointer is what a
 * secret should become, so it stays).
 */
export const REDACTION_KINDS = [
  // Keys and tokens (the detector's shapes).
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
  "private_key_block",
  "url_credentials",
  // Passwords and credentials.
  "password_assignment",
  "credential_assignment",
  "passphrase",
  // Government identifiers.
  "ssn",
  "itin",
  // Payment cards.
  "card_number",
  "card_cvv",
  "card_expiry",
  // Bank.
  "bank_account",
  "aba_routing",
  "iban",
  "swift_bic",
  // Identity documents.
  "drivers_license",
  "passport_number",
  "a_number",
  "medicare_mbi",
  "known_traveler",
  "military_id",
  // Codes and answers.
  "one_time_code",
  "backup_codes",
  "pin",
  "security_answer",
] as const;

export type RedactionKind = (typeof REDACTION_KINDS)[number];

/**
 * A subset for an early pipeline stage (an importer writing files, say): the kinds anchored on a
 * fixed shape or a checksum. Bare digit-run kinds (SSN, bank, codes, identity documents) are left
 * for a later stage that may need to read the original first.
 */
export const SHAPE_REDACTION_KINDS = [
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
  "private_key_block",
  "url_credentials",
  "password_assignment",
  "credential_assignment",
  "passphrase",
  "card_number",
  "card_cvv",
  "iban",
  "swift_bic",
] as const satisfies readonly RedactionKind[];

/** Detector kinds that are kept, not redacted, once the redactor runs. */
export const SECRET_KEPT_KINDS = ["op_reference"] as const satisfies readonly SecretMatchKind[];

/** One kind's count in one envelope: a receipt or an audit event carries only these. */
export interface RedactionCount {
  readonly kind: RedactionKind;
  readonly count: number;
}

/**
 * The redactor's whole answer: the sanitized fields, same count and order, and the counts per kind
 * of what this call removed, in `REDACTION_KINDS` order. Nothing here is derived from a value.
 */
export interface RedactedEnvelope {
  readonly fields: readonly string[];
  readonly redactions: readonly RedactionCount[];
}

/** The three sensitivity tiers, the same names as the `thoughts.sensitivity_tier` column. */
export const SENSITIVITY_TIERS = ["standard", "personal", "restricted"] as const;
export type SensitivityTier = (typeof SENSITIVITY_TIERS)[number];

/** A literal that, when present in a text, raises it to at least `tier`. */
export interface SensitivityRule {
  readonly tier: SensitivityTier;
  readonly literal: string;
}
