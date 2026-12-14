// Synthetic fixtures for the secret-pattern detector. Nothing here is a real credential: every
// token is generated at load time from a fixed seed, and every prefix is assembled from pieces, so
// this source file holds no token-shaped literal for a secret scanner (or a reader) to mistake for
// a live one. Tests use these instead of real secrets.
//
// Three sets:
// - SECRET_POSITIVES: per kind, texts the detector must hold.
// - SECRET_NEGATIVES: prose, process-file lines and code that mention secrets without holding one.
// - SECRET_ID_FAMILIES: generators for ids, hashes and UUIDs, which must never be held; the
//   false-positive measurement draws thousands of each (false-positives.test.ts).

import type { SecretMatchKind } from "../types.ts";

/** mulberry32: a small deterministic generator, so every run sees the same fixtures. */
export function syntheticRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const ALPHABETS = Object.freeze({
  digits: "0123456789",
  hex: "0123456789abcdef",
  hexUpper: "0123456789ABCDEF",
  base32: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
  crockford: "0123456789ABCDEFGHJKMNPQRSTVWXYZ",
  base62: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  base64: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
  base64url: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
});

export function randomString(rng: () => number, alphabet: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

/** Joins pieces, so no token prefix is written contiguously in this file. */
const p = (...pieces: string[]) => pieces.join("");

const PREFIX = Object.freeze({
  sk: p("s", "k-"),
  skLive: p("s", "k_", "live_"),
  rkTest: p("r", "k_", "test_"),
  ghp: p("gh", "p_"),
  gho: p("gh", "o_"),
  githubPat: p("github", "_pat_"),
  xoxb: p("xo", "xb-"),
  xoxp: p("xo", "xp-"),
  xapp: p("xa", "pp-"),
  slackHook: p("https://hooks.", "slack.com/services/"),
  akia: p("AK", "IA"),
  asia: p("AS", "IA"),
  aiza: p("AI", "za"),
  ya29: p("ya", "29."),
  gocspx: p("GOC", "SPX-"),
  googleRefresh: p("1/", "/0"),
  sbSecret: p("sb_", "secret_"),
  jwt: p("ey", "J"),
  keyBegin: p("-----", "BEGIN"),
  keyEnd: p("-----", "END"),
  op: p("op", "://"),
});

function token(rng: () => number) {
  const s = (alphabet: keyof typeof ALPHABETS, length: number) =>
    randomString(rng, ALPHABETS[alphabet], length);
  return { s };
}

function buildPositives(seed: number): Readonly<Record<SecretMatchKind, readonly string[]>> {
  const { s } = token(syntheticRandom(seed));
  const privateKey = (label: string) =>
    [
      `${PREFIX.keyBegin} ${label}PRIVATE KEY-----`,
      s("base64", 64),
      s("base64", 64),
      `${PREFIX.keyEnd} ${label}PRIVATE KEY-----`,
    ].join("\n");
  return Object.freeze({
    sk_key: [
      `${PREFIX.sk}${s("base62", 48)}`,
      `export OPENAI_KEY=${PREFIX.sk}proj-${s("base64url", 120)}`,
      `the key ${PREFIX.sk}ant-api03-${s("base64url", 93)}AA was pasted here`,
      `router: ${PREFIX.sk}or-v1-${s("hex", 64)}`,
    ],
    stripe_key: [`${PREFIX.skLive}${s("base62", 24)}`, `key ${PREFIX.rkTest}${s("base62", 32)}`],
    github_token: [
      `${PREFIX.ghp}${s("base62", 36)}`,
      `git remote set-url origin https://${PREFIX.gho}${s("base62", 36)}@github.example/x.git`,
      `${PREFIX.githubPat}${s("base62", 22)}_${s("base62", 59)}`,
    ],
    slack_token: [
      `${PREFIX.xoxb}${s("digits", 12)}-${s("digits", 13)}-${s("base62", 24)}`,
      `SLACK=${PREFIX.xoxp}${s("digits", 12)}-${s("digits", 12)}-${s("hex", 32)}`,
      `${PREFIX.xapp}1-A${s("base32", 10)}-${s("digits", 13)}-${s("hex", 64)}`,
      `${PREFIX.slackHook}T${s("base32", 8)}/B${s("base32", 10)}/${s("base62", 24)}`,
    ],
    aws_access_key_id: [
      `${PREFIX.akia}${s("base32", 16)}`,
      `aws id ${PREFIX.asia}${s("base32", 16)} for the session`,
    ],
    google_credential: [
      `${PREFIX.aiza}${s("base64url", 35)}`,
      `Authorization header carried ${PREFIX.ya29}${s("base64url", 120)}`,
      `client secret ${PREFIX.gocspx}${s("base64url", 28)}`,
      `refresh ${PREFIX.googleRefresh}${s("base62", 40)}-${s("base64url", 60)}`,
    ],
    supabase_secret_key: [`SUPABASE=${PREFIX.sbSecret}${s("base64url", 32)}`],
    telegram_bot_token: [
      `${s("digits", 9).replace(/^0/, "7")}:AA${s("base62", 33)}`,
      `bot ${s("digits", 10).replace(/^0/, "5")}:AA${s("base62", 33)} is live`,
    ],
    jwt: [
      `${PREFIX.jwt}${s("base64url", 30)}.${PREFIX.jwt}${s("base64url", 80)}.${s("base64url", 43)}`,
      `cookie=${PREFIX.jwt}${s("base64url", 20)}.${PREFIX.jwt}${s("base64url", 40)}.`,
    ],
    bearer_token: [
      `Authorization: Bearer ${s("base64url", 40)}`,
      `curl -H "authorization: bearer ${s("hex", 40)}" https://api.example`,
      `BEARER ${s("base64", 43)}=`,
    ],
    private_key_block: [privateKey("RSA "), privateKey("OPENSSH "), privateKey("")],
    op_reference: [
      `DB_PASSWORD=${PREFIX.op}Example-Vault/app-db/password`,
      `read ${PREFIX.op}Dev/synthetic-item-7/credential?attribute=otp`,
    ],
    password_assignment: [
      `password=${s("base62", 14)}`,
      `DB_PASSWORD: '${s("base62", 17)}7'`,
      `{"user":"sam","password":"Synthetic-${s("digits", 6)}!"}`,
      `mysql --password ${s("base62", 16)} app`,
      `the wifi password: horse${s("digits", 4)}`,
      `https://example.test/login?user=a&passwd=plainword`,
    ],
    credential_assignment: [
      `CLIENT_SECRET=${s("base64url", 32)}`,
      `api_key: ${s("hex", 32)}`,
      `{"access_token": "${s("base62", 40)}", "expires_in": 3600}`,
      `aws_secret_access_key = ${s("base64", 40)}`,
      `APP_SERVICE_ROLE_KEY="${s("base62", 48)}"`,
      `TOKEN=${s("base64url", 43)}==`,
    ],
    url_credentials: [
      `postgresql://app_user:${s("base62", 20)}@db.synthetic.example:5432/app`,
      `git clone https://sam:${s("base62", 24)}@git.synthetic.example/repo.git`,
      `redis://default:${s("hex", 32)}@cache.synthetic.example:6379`,
    ],
  });
}

/** Seeded once; the same fixtures every run and in every test that imports them. */
export const SECRET_POSITIVES = buildPositives(0x5ec7e7);

/** A second, independent draw, so a test can check that held output names no fixture. */
export const SECRET_POSITIVES_ALT = buildPositives(0x0a17e2);

/**
 * Texts that mention secrets, keys and tokens, or look like assignments, without holding one:
 * process-file lines, prose, docs and code.
 */
export const SECRET_NEGATIVES: readonly string[] = Object.freeze([
  "A pure detector for token shapes (`sk-`, `ghp_`, `xox`, `AKIA`, JWT-shaped bearers, `op://` references, `password=`), outcome hold with reason `secret_pattern`.",
  "Secrets live in the team password vault; projects read a gitignored `.env.local` built from a template with `op://` refs.",
  "Never print, log or commit a value; record a grant's scope, never a secret.",
  "The token: provisioned through the intake link, never pasted into chat.",
  "password: see the vault",
  "Password: rotate monthly and never reuse one.",
  "The secret: synthetic-capture-fixture-only is the fixture password in tests.",
  "risk-assessment-2026-10-05-notes-for-the-quarterly-review",
  "task-0192a000-0000-7000-8000-000000000001 and desk-booking-2026-uuid-0192a000",
  "xoxo-see-you-soon-2026-love-from-the-team",
  "sk-learn-notes-on-regression-and-classification",
  "const password = req.body.password;",
  "password = getPassword(user)",
  "if (password === confirmPassword) return true;",
  "def login(username: str, password: str) -> bool:",
  "password: Optional[str] = None",
  "user.password_hash = bcrypt(password)",
  "token_id=0192a000-0000-7000-8000-000000000001 capture_id: 2f1c9a4e-7b3d-4c1e-9f0a-5d6e7f8a9b0c",
  "access_token_expires_in=3600 and refresh_token_ttl: 86400",
  "The bearer of bad news about the 2026 budget arrived early.",
  "Authorization: Bearer <token>",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell or template placeholder is the fixture, not a template.
  'curl -H "Authorization: Bearer ${TOKEN}" https://api.example',
  "Authorization: Bearer $APP_TOKEN",
  "postgres://user:password@localhost:5432/db",
  "https://example.com:443/path?q=1 and http://localhost:8080/health",
  "git@github.com:example/notes-app.git",
  "mailto:sam@example.com",
  "op://<vault>/<item>/<field> is the reference shape",
  "-----BEGIN PUBLIC KEY----- and -----BEGIN CERTIFICATE----- are fine to keep",
  "AKIA is the prefix AWS uses for long-term access key ids.",
  'eyJ is base64 for {" and starts every JWT header.',
  "Read the security guide before entering passwords, tokens, API keys or one-time codes.",
  "Never ask a user to paste a secret into chat. Send them the secure upload form instead.",
  "The HMAC binding keys for the staging account are already generated.",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell or template placeholder is the fixture, not a template.
  "api_key=YOUR_API_KEY and client_secret: ${CLIENT_SECRET} in the template",
  "password=******** in the redacted log",
  "Write it as a tight `password=value` in the env file, never `password = value` in code.",
  "export DB_PASSWORD=$(op read op://<vault>/db/password)",
  "secret_id: 1234 and secret_ref=vault-item-7",
  "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "commit 5d41c0e7a docs: worker 3f9be21a heartbeat",
  "Scheduler: worker 3f9be21a (session local_6a1f0c2e-1d2b-4c3d-9e8f-0a1b2c3d4e5f) - heartbeat 9:12 AM",
  "data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXX0=",
]);

type Rng = () => number;
const draw = (rng: Rng, alphabet: keyof typeof ALPHABETS, length: number) =>
  randomString(rng, ALPHABETS[alphabet], length);

function uuid(rng: Rng, version: "4" | "7"): string {
  const hex = draw(rng, "hex", 32).split("");
  hex[12] = version;
  hex[16] = "89ab"[Math.floor(rng() * 4)] ?? "8";
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Ids, hashes and UUIDs the detector must never hold, bare and in the neutral contexts they appear
 * in (a key-value line, a JSON field, a path). Each generator draws one sample.
 */
export const SECRET_ID_FAMILIES: Readonly<Record<string, (rng: Rng) => string>> = Object.freeze({
  uuid_v4: (rng) => uuid(rng, "4"),
  uuid_v4_upper: (rng) => uuid(rng, "4").toUpperCase(),
  uuid_v7: (rng) => uuid(rng, "7"),
  uuid_compact: (rng) => uuid(rng, "4").replaceAll("-", ""),
  uuid_compact_upper: (rng) => uuid(rng, "4").replaceAll("-", "").toUpperCase(),
  uuid_in_context: (rng) =>
    `thought_uid=${uuid(rng, "4")} capture_id: ${uuid(rng, "7")} {"token_id":"${uuid(rng, "4")}"}`,
  md5: (rng) => draw(rng, "hex", 32),
  sha1: (rng) => draw(rng, "hex", 40),
  sha256: (rng) => draw(rng, "hex", 64),
  sha256_upper: (rng) => draw(rng, "hexUpper", 64),
  sha512: (rng) => draw(rng, "hex", 128),
  sha256_base64: (rng) => `${draw(rng, "base64", 43)}=`,
  sha256_base64url: (rng) => draw(rng, "base64url", 43),
  hash_in_context: (rng) =>
    `sha256:${draw(rng, "hex", 64)} fingerprint=${draw(rng, "hex", 40)} digest ${draw(rng, "base64", 43)}=`,
  git_sha: (rng) => `commit ${draw(rng, "hex", 7 + Math.floor(rng() * 34))}`,
  ulid: (rng) => draw(rng, "crockford", 26),
  nanoid: (rng) => draw(rng, "base64url", 21),
  ksuid: (rng) => draw(rng, "base62", 27),
  object_id: (rng) => draw(rng, "hex", 24),
  snowflake: (rng) => `${1 + Math.floor(rng() * 9)}${draw(rng, "digits", 18)}`,
  card_like_digits: (rng) => draw(rng, "digits", 16),
  base32_id: (rng) => draw(rng, "base32", 16 + Math.floor(rng() * 17)),
  drive_file_id: (rng) => `1${draw(rng, "base64url", 43)}`,
  path_with_ids: (rng) =>
    `/data/transcripts/${uuid(rng, "4")}/${draw(rng, "hex", 12)}.jsonl#L${Math.floor(rng() * 999)}`,
  session_line: (rng) =>
    `session local_${uuid(rng, "4")} thread ${draw(rng, "hex", 8)} at ${draw(rng, "digits", 10)}`,
});
