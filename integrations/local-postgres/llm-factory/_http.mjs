// Shared HTTP helpers for the Node LLM factory.
// Ported from shared/llm_factory (Vertex-format request/response + 429 backoff).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let _insecureDispatcher; // lazy undici Agent for PROXY_INSECURE_TLS

async function insecureDispatcher() {
  if (_insecureDispatcher === undefined) {
    try {
      const { Agent } = await import("undici");
      _insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    } catch {
      _insecureDispatcher = null; // undici not available; fall back to normal fetch
    }
  }
  return _insecureDispatcher;
}

/**
 * POST JSON with bearer auth, retrying on 429 with exponential backoff.
 * Throws on non-2xx (after retries) with a truncated body for diagnostics.
 */
export async function postJson(url, body, bearer, opts = {}) {
  const {
    retries = Number(process.env.MAX_LLM_RETRIES || 5),
    retryDelayMs = Number(process.env.LLM_RETRY_DELAY_MS || 2000),
    insecure = false,
    timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 120000),
  } = opts;

  const headers = { "Content-Type": "application/json" };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;

  const dispatcher = insecure ? await insecureDispatcher() : undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
      if (r.status === 429 && attempt < retries) {
        await sleep(retryDelayMs * 2 ** attempt);
        continue;
      }
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        throw new Error(`HTTP ${r.status} ${url}\n${t.slice(0, 600)}`);
      }
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Build a Vertex AI generateContent payload (system folded into contents). */
export function buildGenPayload({ system, prompt, jsonMode }) {
  const contents = [];
  if (system) contents.push({ role: "user", parts: [{ text: `System: ${system}` }] });
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const gen = {
    temperature: Number(process.env.LLM_TEMPERATURE || 0.7),
    topP: 0.95,
    topK: 40,
    maxOutputTokens: Number(process.env.DEFAULT_LLM_MAX_TOKENS || 8192),
    // budget 0 = thinking off (keeps gemini-2.5/3-flash latency low). Override
    // with THINKING_BUDGET>0 for models that reject 0 (e.g. 2.5-pro).
    thinkingConfig: { thinkingBudget: Number(process.env.THINKING_BUDGET || 0) },
  };
  if (jsonMode) gen.responseMimeType = "application/json";
  return { contents, generationConfig: gen };
}

/** Concatenate all text parts from a Vertex generateContent response. */
export function textFromVertex(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw new Error(`Unexpected Vertex response: ${JSON.stringify(data).slice(0, 300)}`);
  return parts.map((p) => p.text || "").join("");
}
