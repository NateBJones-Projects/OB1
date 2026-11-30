// vertex_proxy/<model> — Vertex AI format via the Raw Connector proxy.
// Ported from shared/llm_factory backends/litellm/vertex_proxy.py + restored embedding_client.py.
import { postJson, buildGenPayload, textFromVertex } from "../_http.mjs";

const trimSlash = (s) => (s || "").replace(/\/+$/, "");

function root(env) {
  const base = trimSlash(env.PROXY_BASE_URL);
  const bp = (env.VERTEX_PROXY_BASE_PATH || "").trim().replace(/^\/+|\/+$/g, "");
  const cid = env.PROXY_CONNECTOR_ID || "";
  return bp ? `${base}/${bp}/api/connectors/${cid}` : `${base}/api/connectors/${cid}`;
}
const project = (env) =>
  env.GOOGLE_CLOUD_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || env.VERTEXAI_PROJECT || "no-project";

function genStyle(env) {
  const s = (env.VERTEX_PROXY_GENERATE_PATH_STYLE || "vertex").trim().toLowerCase();
  return ["vertex", "global", "studio"].includes(s) ? s : "vertex";
}
function embStyle(env) {
  const s = (env.VERTEX_PROXY_EMBEDDING_PATH_STYLE || "").trim().toLowerCase();
  if (["vertex", "global"].includes(s)) return s;
  return genStyle(env) === "global" ? "global" : "vertex";
}
const locFor = (env, style) =>
  style === "global" ? "global" : env.VERTEX_LOCATION || env.VERTEXAI_LOCATION || "us-central1";

const insecure = (env) => /^(1|true|yes)$/i.test(env.PROXY_INSECURE_TLS || "");

function predictUrl(model, env) {
  const style = embStyle(env);
  return `${root(env)}/v1/projects/${project(env)}/locations/${locFor(env, style)}/publishers/google/models/${model}:predict`;
}
function generateUrl(model, env) {
  const style = genStyle(env);
  if (style === "studio") return `${root(env)}/v1beta/models/${model}:generateContent`;
  return `${root(env)}/v1/projects/${project(env)}/locations/${locFor(env, style)}/publishers/google/models/${model}:generateContent`;
}

// Vertex predict body; requests a specific output dimension when EMBEDDING_DIM is set
// so every provider in an embedding chain returns the same size.
function embedBody(instances, env) {
  const body = { instances };
  const dim = Number(env.EMBEDDING_DIM || 0);
  if (dim) body.parameters = { outputDimensionality: dim };
  return body;
}

export async function embed(model, text, env) {
  const data = await postJson(predictUrl(model, env), embedBody([{ content: text }], env), env.PROXY_AUTH_TOKEN, {
    insecure: insecure(env),
  });
  return data.predictions[0].embeddings.values;
}

export async function embedBatch(model, texts, env) {
  const data = await postJson(
    predictUrl(model, env),
    embedBody(texts.map((t) => ({ content: t })), env),
    env.PROXY_AUTH_TOKEN,
    { insecure: insecure(env) }
  );
  return data.predictions.map((p) => p.embeddings.values);
}

export async function chat(model, opts, env) {
  const data = await postJson(generateUrl(model, env), buildGenPayload(opts), env.PROXY_AUTH_TOKEN, {
    insecure: insecure(env),
  });
  return textFromVertex(data);
}
