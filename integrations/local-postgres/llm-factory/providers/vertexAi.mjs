// vertex_ai/<model> — direct Vertex AI (your cloud Gemini), authed via gcloud ADC.
// Ported from shared/llm_factory: gemini-3.x pins location=global; others use the env region.
import { GoogleAuth } from "google-auth-library";
import { postJson, buildGenPayload, textFromVertex } from "../_http.mjs";

let _auth;
async function token() {
  _auth ??= new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const client = await _auth.getClient();
  const t = await client.getAccessToken();
  return typeof t === "string" ? t : t.token;
}

const project = (env) =>
  env.VERTEXAI_PROJECT || env.GOOGLE_CLOUD_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT;
const host = (loc) =>
  loc === "global" ? "https://aiplatform.googleapis.com" : `https://${loc}-aiplatform.googleapis.com`;

// gemini-3.x is only served on the global endpoint (per llm_factory.vertex_location_for)
function locFor(model, env) {
  if (model.startsWith("gemini-3")) return "global";
  return env.VERTEXAI_LOCATION || env.VERTEX_LOCATION || "us-central1";
}

export async function chat(model, opts, env) {
  const loc = locFor(model, env);
  const url = `${host(loc)}/v1/projects/${project(env)}/locations/${loc}/publishers/google/models/${model}:generateContent`;
  const data = await postJson(url, buildGenPayload(opts), await token());
  return textFromVertex(data);
}

function embedBody(instances, env) {
  const body = { instances };
  const dim = Number(env.EMBEDDING_DIM || 0);
  if (dim) body.parameters = { outputDimensionality: dim };
  return body;
}

export async function embed(model, text, env) {
  const loc = env.VERTEXAI_LOCATION || env.VERTEX_LOCATION || "us-central1";
  const url = `${host(loc)}/v1/projects/${project(env)}/locations/${loc}/publishers/google/models/${model}:predict`;
  const data = await postJson(url, embedBody([{ content: text }], env), await token());
  return data.predictions[0].embeddings.values;
}

export async function embedBatch(model, texts, env) {
  const loc = env.VERTEXAI_LOCATION || env.VERTEX_LOCATION || "us-central1";
  const url = `${host(loc)}/v1/projects/${project(env)}/locations/${loc}/publishers/google/models/${model}:predict`;
  const data = await postJson(url, embedBody(texts.map((t) => ({ content: t })), env), await token());
  return data.predictions.map((p) => p.embeddings.values);
}
