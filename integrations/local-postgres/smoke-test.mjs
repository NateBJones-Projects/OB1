/**
 * Smoke test — verifies the running server without touching OpenRouter.
 * Checks: auth rejection, MCP initialize, tools/list returns the 6 tools.
 * Also verifies DB connectivity via a direct `thought_stats` call (no embeddings needed).
 *
 * Usage:  node smoke-test.mjs        (server must be running on PORT)
 */
import "dotenv/config";

const PORT = Number(process.env.PORT || 8787);
const KEY = process.env.MCP_ACCESS_KEY;
const BASE = `http://localhost:${PORT}/`;

let pass = 0,
  fail = 0;
const ok = (c, l) => (c ? (pass++, console.log(`  ✓ ${l}`)) : (fail++, console.error(`  ✗ ${l}`)));

async function rpc(body, key = KEY) {
  const r = await fetch(BASE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(key ? { "x-brain-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  if (text.startsWith("{") || text.startsWith("[")) json = JSON.parse(text);
  else {
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    if (line) json = JSON.parse(line.slice(6));
  }
  return { status: r.status, json };
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } },
};

console.log("\n[1] auth: wrong key → JSON-RPC error");
{
  const { status, json } = await rpc(INIT, "wrong");
  ok(status === 200, "HTTP 200 (envelope, not bare 401)");
  ok(json?.error?.code === -32001, "error code -32001");
}

console.log("\n[2] initialize");
{
  const { status, json } = await rpc(INIT);
  ok(status === 200, "HTTP 200");
  ok(json?.result?.protocolVersion != null, "protocolVersion present");
}

console.log("\n[3] tools/list has all 6 tools");
{
  const { json } = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const names = (json?.result?.tools || []).map((t) => t.name).sort();
  const expected = ["capture_thought", "fetch", "list_thoughts", "search", "search_thoughts", "thought_stats"];
  ok(JSON.stringify(names) === JSON.stringify(expected), `tools = ${names.join(", ")}`);
}

console.log("\n[4] thought_stats (real DB round-trip, no OpenRouter)");
{
  const { json } = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "thought_stats", arguments: {} },
  });
  const text = json?.result?.content?.[0]?.text || "";
  ok(/Total thoughts:/.test(text), `DB reachable — "${text.split("\n")[0]}"`);
}

console.log(`\n${"─".repeat(48)}\n${pass + fail} checks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
