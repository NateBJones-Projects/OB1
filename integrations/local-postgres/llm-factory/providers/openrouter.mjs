// openrouter/<model> — OpenRouter gateway (additional option / fallback).
// model may contain slashes, e.g. openrouter/openai/gpt-4o-mini -> model="openai/gpt-4o-mini".
const BASE = "https://openrouter.ai/api/v1";

const authHeaders = (env) => ({
  Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
  "Content-Type": "application/json",
});

export async function embed(model, text, env) {
  const body = { model, input: text };
  // Request a specific output dimension so this matches the rest of the chain.
  // OPENROUTER_EMBEDDING_DIM overrides; otherwise use the global EMBEDDING_DIM.
  const dim = Number(env.OPENROUTER_EMBEDDING_DIM || env.EMBEDDING_DIM || 0);
  if (dim) body.dimensions = dim;
  const r = await fetch(`${BASE}/embeddings`, { method: "POST", headers: authHeaders(env), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`OpenRouter embeddings ${r.status}: ${await r.text().catch(() => "")}`);
  return (await r.json()).data[0].embedding;
}

export async function chat(model, { system, prompt, jsonMode }, env) {
  const body = {
    model,
    messages: [
      ...(system ? [{ role: "system", content: system }] : []),
      { role: "user", content: prompt },
    ],
  };
  if (jsonMode) body.response_format = { type: "json_object" };
  const r = await fetch(`${BASE}/chat/completions`, { method: "POST", headers: authHeaders(env), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`OpenRouter chat ${r.status}: ${await r.text().catch(() => "")}`);
  return (await r.json()).choices[0].message.content;
}
