// LLMFactory (Node port of shared/llm_factory) — provider CHAINS with failover/race.
//
// Principles kept from the Python factory:
//   - provider string  <scheme>/<model>  (schemes: vertex_ai | vertex_proxy | openrouter)
//   - one unified surface (chat / embed / embedBatch) regardless of provider
//   - env-driven configuration, same var names where they overlap
//
// Beyond the Python factory (answers "proxy + openrouter in parallel"):
//   - LLM_CHAT_PROVIDERS / LLM_EMBEDDING_PROVIDERS are COMMA-SEPARATED CHAINS
//   - LLM_ROUTING = failover (try in order) | race (hedge in parallel, first success wins)
//   - embeddings are dimension-guarded against EMBEDDING_DIM so a wrong-size
//     fallback is skipped instead of silently corrupting the pgvector column.
import * as vertexAi from "./providers/vertexAi.mjs";
import * as vertexProxy from "./providers/vertexProxy.mjs";
import * as openrouter from "./providers/openrouter.mjs";

const REGISTRY = { vertex_ai: vertexAi, vertex_proxy: vertexProxy, openrouter };

function parseSpec(spec) {
  const s = spec.trim();
  const i = s.indexOf("/");
  if (i < 0) throw new Error(`Bad provider spec "${spec}" — expected <scheme>/<model>`);
  const scheme = s.slice(0, i);
  const model = s.slice(i + 1);
  const provider = REGISTRY[scheme];
  if (!provider) throw new Error(`Unknown provider "${scheme}". Supported: ${Object.keys(REGISTRY).join(", ")}`);
  return { scheme, model, provider, label: `${scheme}/${model}` };
}

function parseChain(listEnv, singleEnv, fallback, env) {
  const raw = (env[listEnv] || env[singleEnv] || fallback).split(",").map((x) => x.trim()).filter(Boolean);
  return raw.map(parseSpec);
}

// Run a chain: failover tries each in order; race hedges all in parallel and
// takes the first that resolves. `validate` (optional) rejects a bad result so
// the chain moves on (used for the embedding dimension guard).
async function runChain(chain, routing, call, validate) {
  const attempt = async (link) => {
    const out = await call(link);
    if (validate) validate(link, out);
    return { out, link };
  };

  if (routing === "race") {
    // Promise.any resolves on first fulfillment; if all fail it throws a bare
    // AggregateError ("All promises were rejected") that hides the cause, so
    // unwrap it and report each provider's real error (as failover does).
    try {
      const { out, link } = await Promise.any(
        chain.map((link) =>
          attempt(link).catch((e) => {
            throw new Error(`${link.label}: ${e.message}`);
          })
        )
      );
      return { out, used: link.label };
    } catch (e) {
      if (!(e instanceof AggregateError)) throw e;
      throw new Error(`All providers failed:\n  - ${e.errors.map((x) => x.message).join("\n  - ")}`);
    }
  }

  const errors = [];
  for (const link of chain) {
    try {
      const { out } = await attempt(link);
      return { out, used: link.label };
    } catch (e) {
      errors.push(`${link.label}: ${e.message}`);
    }
  }
  throw new Error(`All providers failed:\n  - ${errors.join("\n  - ")}`);
}

export class LLMFactory {
  constructor({ chatChain, embedChain, routing, embeddingDim, env }) {
    this.chatChain = chatChain;
    this.embedChain = embedChain;
    this.routing = routing;
    this.embeddingDim = embeddingDim; // number | null
    this.env = env;
  }

  static fromEnv(env = process.env) {
    const chatChain = parseChain("LLM_CHAT_PROVIDERS", "LLM_FACTORY_PROVIDER", "vertex_ai/gemini-3.5-flash", env);
    const embedChain = parseChain(
      "LLM_EMBEDDING_PROVIDERS",
      "LLM_FACTORY_EMBEDDING_MODEL",
      "vertex_proxy/gemini-embedding-001",
      env
    );
    const routing = (env.LLM_ROUTING || "failover").trim().toLowerCase() === "race" ? "race" : "failover";
    const embeddingDim = env.EMBEDDING_DIM ? Number(env.EMBEDDING_DIM) : null;
    return new LLMFactory({ chatChain, embedChain, routing, embeddingDim, env });
  }

  #guardDim(link, vec) {
    if (this.embeddingDim && Array.isArray(vec) && vec.length !== this.embeddingDim) {
      throw new Error(
        `dimension ${vec.length} != EMBEDDING_DIM ${this.embeddingDim} (DB column is fixed-size; skipping this provider)`
      );
    }
  }

  async chat(opts) {
    const { out } = await runChain(this.chatChain, this.routing, (l) => l.provider.chat(l.model, opts, this.env));
    return out;
  }

  async embed(text) {
    const { out } = await runChain(
      this.embedChain,
      this.routing,
      (l) => l.provider.embed(l.model, text, this.env),
      (l, vec) => this.#guardDim(l, vec)
    );
    return out;
  }

  async embedBatch(texts) {
    const { out } = await runChain(
      this.embedChain,
      this.routing,
      (l) => (l.provider.embedBatch ? l.provider.embedBatch(l.model, texts, this.env) : Promise.all(texts.map((t) => l.provider.embed(l.model, t, this.env)))),
      (l, vecs) => vecs.forEach((v) => this.#guardDim(l, v))
    );
    return out;
  }

  describe() {
    return {
      routing: this.routing,
      chat: this.chatChain.map((l) => l.label),
      embedding: this.embedChain.map((l) => l.label),
      embeddingDim: this.embeddingDim,
    };
  }
}
