// Synthetic and false-positive sets for the redaction catalogue, per kind. Published test values
// only: the Stripe test cards, SSA advertising and voided SSNs, the IBAN registry's examples, the
// CMS sample MBI and a published routing number. Key and token shapes come from the detector's
// seeded generator, so this file holds no token-shaped literal.
//
// Each positive names the planted value, so a test can assert that no substring of it longer than
// three characters survives anywhere in the envelope.

import { SECRET_POSITIVES } from "./synthetic-corpus.ts";
import type { RedactionKind } from "../types.ts";

export interface PlantedValue {
  readonly kind: RedactionKind;
  /** The whole text, holding `value` once. */
  readonly text: string;
  /** The value the redactor must remove entirely. */
  readonly value: string;
}

const plant = (kind: RedactionKind, template: string, value: string): PlantedValue => ({
  kind,
  text: template.replace("{v}", value),
  value,
});

/** The detector positive's token: the first match of its shape for that kind, scheme words excluded. */
function detectorToken(kind: RedactionKind, index: number, shape: RegExp): PlantedValue {
  const text = SECRET_POSITIVES[kind as keyof typeof SECRET_POSITIVES]?.[index] ?? "";
  const value = text.match(shape)?.[0] ?? "";
  return { kind, text, value };
}

/** Positives per kind: each must redact with its kind and ordinal 1, and leave nothing of the value. */
export const REDACTION_POSITIVES: readonly PlantedValue[] = Object.freeze([
  // Keys and tokens (the detector's seeded shapes).
  detectorToken("sk_key", 0, /sk-[A-Za-z0-9_-]+/),
  detectorToken("sk_key", 2, /sk-[A-Za-z0-9_-]+/),
  detectorToken("stripe_key", 0, /[sr]k_(?:live|test)_[A-Za-z0-9]+/),
  detectorToken("github_token", 0, /gh[pousr]_[A-Za-z0-9]+/),
  detectorToken("github_token", 2, /github_pat_[A-Za-z0-9_]+/),
  detectorToken("slack_token", 0, /xox[a-z]-[A-Za-z0-9-]+/),
  detectorToken("slack_token", 3, /hooks\.slack\.com\/services\/[A-Za-z0-9/]+/),
  detectorToken("aws_access_key_id", 1, /(?:AKIA|ASIA)[A-Z0-9]{16}/),
  detectorToken("google_credential", 0, /AIza[0-9A-Za-z_-]{35}/),
  detectorToken("google_credential", 3, /1\/\/0[0-9A-Za-z_-]+/),
  detectorToken("supabase_secret_key", 0, /sb_secret_[A-Za-z0-9_-]+/),
  detectorToken("telegram_bot_token", 1, /\d{8,10}:[A-Za-z0-9_-]{35}/),
  detectorToken("jwt", 0, /eyJ[A-Za-z0-9_.-]+/),
  detectorToken("bearer_token", 0, /(?<=Bearer )[A-Za-z0-9._~+/-]+/),
  detectorToken("private_key_block", 0, /-----BEGIN[\s\S]+?KEY-----[\s\S]+?KEY-----/),
  detectorToken("url_credentials", 0, /app_user:[A-Za-z0-9]+/),
  plant("url_credentials", "clone https://{v}@git.synthetic.example/repo.git", "sam:Hq7vLm2pXc9r"),
  // Passwords and credentials: the whole value, spaces inside quotes, all-letter values.
  plant("password_assignment", "wifi password: {v}", "correct horse battery staple"),
  plant("password_assignment", '{"user":"sam","password":"{v}"}', "Tangerine Velvet 42!"),
  plant("password_assignment", "DB_PASSWORD={v}", "Sup3rS3cretX"),
  plant("password_assignment", "pwd = '{v}'", "plainwordonly"),
  plant("password_assignment", "mysql --password {v} app", "Qz8mWv2kLp"),
  // Brackets do not make a labelled value code: redacted whole.
  plant("password_assignment", "password: {v}", "ab(cd!2"),
  plant("password_assignment", "router password: {v} for guests", "x(7Kq)wm"),
  plant("password_assignment", "password: {v}", "[Bl4ck-cat]"),
  plant("password_assignment", "wifi password: {v}", "{hunter22}"),
  plant("password_assignment", "password: {v}", "Opal[9]river"),
  // A word then a bracket is code only when the group's content is.
  plant("password_assignment", "password: {v}", "Deploy(2024)"),
  plant("password_assignment", "DB_PASSWORD={v}", "Tr0ub4dor[7]"),
  plant("password_assignment", "password: {v}", "Qz8m(x;y)"),
  plant("password_assignment", "password: {v}", "(Blackcat)"),
  plant("passphrase", "passphrase: {v}", "violet otter lamp quarry"),
  plant("credential_assignment", "api key: {v}", "zq81mhd02lkasdpw"),
  plant("credential_assignment", "token = {v}", "Aa1Bb2Cc3Dd4Ee5"),
  plant("credential_assignment", "client_secret: {v}", "fennelquartzmeadow"),
  // Government identifiers: SSA's voided Woolworth card and advertising ranges, ITIN groups.
  plant("ssn", "SSN: {v}", "078-05-1120"),
  plant("ssn", "my social security number is {v}", "219 09 9999"),
  plant("ssn", "ssn={v}", "219099999"),
  plant("itin", "ITIN {v} for the return", "912-70-1234"),
  plant("itin", "taxpayer id {v}", "987-65-4320"),
  // Payment cards: Stripe's published test numbers.
  plant("card_number", "card {v}", "4242424242424242"),
  plant("card_number", "Visa {v} exp soon", "4000 0566 5566 5556"),
  plant("card_number", "paid with {v}", "5555555555554444"),
  plant("card_number", "mc {v}", "2223003122003222"),
  plant("card_number", "amex {v}", "3782 822463 10005"),
  plant("card_number", "discover {v}", "6011-1111-1111-1117"),
  plant("card_number", "diners {v}", "36227206271667"),
  plant("card_number", "jcb {v}", "3566002020360505"),
  plant("card_number", "unionpay {v}", "6200000000000005"),
  plant("card_cvv", "CVV: {v}", "7391"),
  plant("card_cvv", "security code {v} on the back", "482"),
  plant("card_expiry", "card expires {v}", "08/29"),
  plant("card_expiry", "exp {v}", "11/2031"),
  // Bank.
  plant("bank_account", "account number {v}", "000123456789"),
  plant("bank_account", "wire to acct {v}", "98765432101"),
  plant("aba_routing", "routing number {v}", "021000021"),
  plant("aba_routing", "ABA {v}", "011000015"),
  plant("iban", "IBAN {v}", "GB82 WEST 1234 5698 7654 32"),
  plant("iban", "pay to {v} please", "DE89370400440532013000"),
  plant("iban", "konto {v}", "FR1420041010050500013M02606"),
  plant("swift_bic", "SWIFT: {v}", "DEUTDEFF500"),
  plant("swift_bic", "BIC {v}", "NWBKGB2L"),
  // Identity documents.
  plant("drivers_license", "driver's license {v}", "D1234567"),
  plant("drivers_license", "DL# {v}", "123-456-789"),
  plant("passport_number", "passport number {v}", "963545637"),
  plant("passport_number", "Passport: {v}", "C03005988"),
  plant("a_number", "A-number {v}", "A123456789"),
  plant("a_number", "alien registration {v}", "A-12345678"),
  plant("medicare_mbi", "Medicare MBI {v}", "1EG4-TE5-MK73"),
  plant("known_traveler", "Global Entry KTN {v}", "987654321"),
  plant("known_traveler", "Known Traveler Number: {v}", "TT1234567"),
  plant("military_id", "DoD ID {v}", "1234567890"),
  // Codes and answers.
  plant("one_time_code", "Your verification code is {v}", "482913"),
  plant("one_time_code", "2FA: {v}", "559 201"),
  plant("one_time_code", "Your code is {v}", "7724"),
  plant("one_time_code", "{v} is your Google verification code", "G-604117"),
  plant("backup_codes", "Backup codes: {v}", "1234 5678, 9012 3456"),
  plant("backup_codes", "GitHub recovery codes\n{v}", "a1b2c-3d4e5\nf6g7h-8i9j0"),
  plant("pin", "PIN: {v}", "4931"),
  plant("pin", "my pin is {v}", "820144"),
  plant("security_answer", "Mother's maiden name: {v}", "Quillfeather"),
  plant("security_answer", "Security question: first pet? Answer: {v}", "Mr Whiskers"),
]);

/**
 * Texts that must give zero redactions. Ids, hashes and UUIDs (upper-case UUIDs too) come from
 * the detector's generators, drawn by the tests.
 */
export const REDACTION_NEGATIVES: readonly string[] = Object.freeze([
  // Git SHAs, ISO timestamps, Unix epochs.
  "commit 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c landed",
  "2026-10-05T21:14:07.123Z and 2026-10-05 17:14:07-04:00",
  "epoch 1759700047 and 1759700047123 ms",
  // Phone numbers and ZIP+4.
  "call (212) 555-0147 or +1 646 555 0199 or 212-555-0147",
  "mail to Albany, NY 12207-1234; ZIP 10001",
  // Nine-digit order and invoice numbers without a context word; an ABA-valid nine digits too.
  "order 123456789 shipped",
  "invoice #482913077 is paid",
  "reference 021000021 on the slip",
  "the hyphenated 078-05-1120 alone",
  // Sixteen digits that pass Luhn without a card prefix.
  "tracking 1234567812345670",
  "batch 8000000000000006 queued",
  "id 9111111111111111 and 7000000000000008",
  // ISBNs, IP addresses, version strings.
  "ISBN 978-0-306-40615-7 and ISBN-10 0-306-40615-2",
  "host 192.168.10.254 and 10.0.0.1:8080, ::1",
  "v2.41.0 and 1.2.3-rc.4 and node 22.11.0",
  // Measurements and prices.
  "$1,234.56 and 4,500 mg and 12.5 kg and 98.6 F and 2048 MB",
  "the card costs $250 and the CVV field was empty",
  // Twelve common English words in a row.
  "the quick brown fox jumps over the lazy dog while we wait for the bus",
  "please remember to pick up milk eggs bread and coffee on the way home",
  "abandon ability able about above absent absorb abstract absurd abuse access accident",
  // Prose about secrets (the detector's negatives, which the label rules must not read as values).
  "password: see the vault",
  "Password: rotate monthly and never reuse one.",
  "The token: provisioned through the intake link, never pasted into chat.",
  "password: string",
  "token: string | undefined",
  "const password = req.body.password;",
  "password = getPassword(user)",
  "key = getKey()",
  "secret = config.secret",
  'secret = cfg["x"]',
  "token: <token>",
  'password: {"from": "vault"}',
  "password: Optional[str] = None",
  "type: Option[str]",
  "password: {password}",
  "password: <password>",
  "password: ${PASSWORD}",
  "password: %PASSWORD%",
  "password: [your password]",
  "password: (redacted)",
  "secret = env('SECRET')",
  "token = vault[name]",
  "key = get(config.key)",
  "items: Array<string>",
  "Authorization: Bearer <token>",
  "postgres://user:password@localhost:5432/db",
  "https://example.com:443/path?q=1",
  "op://Example-Vault/app-db/password is the reference",
  "-----BEGIN PUBLIC KEY----- and -----BEGIN CERTIFICATE-----",
  // Codes that are not one-time codes.
  "zip code 10001 and area code 212 and error code 5012 and HTTP status code 503",
  "the code shipped in 2024 and the code review is at 1500",
  "Section 1983 claim and docket 2026",
  // Account ids and routing words without a value shape.
  "the account was opened in March and the routing table changed",
  "PIN the tab, then press 3",
  "The Medicare enrollment period runs until December 7",
  "passport photos cost $15 at the store",
]);
