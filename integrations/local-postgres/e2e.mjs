// End-to-end: capture a thought (real embedding + metadata) then search for it.
import "dotenv/config";
const PORT = Number(process.env.PORT || 8787);
const KEY = process.env.MCP_ACCESS_KEY;
const BASE = `http://localhost:${PORT}/`;

async function call(name, args) {
  const r = await fetch(BASE, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  let json = text.startsWith("{") ? JSON.parse(text) : JSON.parse((text.split("\n").find((l) => l.startsWith("data: ")) || "data: {}").slice(6));
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result?.content?.[0]?.text ?? "";
}

const note = "Dmitry is building Open Brain on local Postgres with a Node LLM factory that routes Vertex Gemini and OpenRouter.";
console.log("→ capture_thought ...");
console.log("  ", await call("capture_thought", { content: note }));

console.log("→ search_thoughts 'what is Dmitry building?' ...");
console.log(await call("search_thoughts", { query: "what is Dmitry building?", threshold: 0.2, limit: 3 }));
