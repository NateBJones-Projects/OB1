"""A fake Open Brain: the core MCP endpoint and Supabase REST over one row list.

MCP mirrors upstream server/index.ts: a missing or wrong x-brain-key gets a
JSON-RPC -32001 error with HTTP 200; capture_thought stores content verbatim
and answers "Captured as thought"; search answers {"results":[{id,title,url}]}
as text. REST mirrors PostgREST for the thoughts table.

Search results are configured per question as a list of entries. An entry that
is a corpus fixture ID resolves to the backend ID of the row holding that
fixture's text; any other string is passed through as a literal backend ID.
By default each question returns its case's rankings from Danny's contract
observations.
"""

import json
import re
import uuid
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Set

from harness.types import Response, TransportError

from . import env, paths
from .fake_transport import FakeTransport, json_response

UNAUTHORIZED = -32001
DIMENSIONS = 1536


@dataclass
class FakeBrain:
    mcp_url: str = env.MCP_URL
    mcp_key: str = env.MCP_KEY
    supabase_url: str = env.SUPABASE_URL
    service_role_key: str = env.SERVICE_ROLE_KEY
    rows: List[dict] = field(default_factory=list)  # {"id", "content", "embedding"}
    tools: List[str] = field(default_factory=lambda: ["search", "fetch", "capture_thought", "list_thoughts"])
    search_results: Dict[str, list] = field(default_factory=dict)  # question -> entries
    search_failures: Dict[str, str] = field(default_factory=dict)  # question -> "isError"|"jsonrpc"|"http"|"transport"
    capture_failures: Set[str] = field(default_factory=set)  # texts whose capture fails
    store_transform: Optional[Callable[[str], str]] = None  # applied to content before storing
    sse: bool = False  # answer MCP calls as text/event-stream
    embedding_as_text: bool = True  # pgvector's text form, as PostgREST returns it
    dimensions: int = DIMENSIONS

    def __post_init__(self):
        by_case = paths.contract_cases()
        for q in paths.questions():
            self.search_results.setdefault(
                q["question"], [r["record_id"] for r in by_case[q["case_id"]]["results"]]
            )

    # ---- setup helpers -------------------------------------------------
    def install(self, transport: FakeTransport):
        transport.route("POST", self.mcp_url, self._mcp)
        transport.route("HEAD", f"{self.supabase_url}/rest/v1/thoughts", self._rest)
        transport.route("GET", f"{self.supabase_url}/rest/v1/thoughts", self._rest)
        transport.route("DELETE", f"{self.supabase_url}/rest/v1/thoughts", self._rest)
        return self

    def add_rows(self, count):
        """Pre-existing rows, e.g. a brain that is not empty."""
        for i in range(count):
            self._store(f"pre-existing thought {i}")

    def backend_id_for_fixture(self, fixture_id):
        text = next(r["text"] for r in paths.corpus() if r["id"] == fixture_id)
        return next(row["id"] for row in self.rows if row["content"] == text)

    # ---- MCP -----------------------------------------------------------
    def _store(self, content):
        if self.store_transform is not None:
            content = self.store_transform(content)
        embedding = [0.001 * (i % 7) for i in range(self.dimensions)]
        self.rows.append({"id": str(uuid.uuid4()), "content": content, "embedding": embedding})

    def _mcp(self, request):
        message = request.json()
        rpc_id = message.get("id")
        if request.header("x-brain-key") != self.mcp_key:
            return self._rpc(rpc_id, error={"code": UNAUTHORIZED,
                                            "message": "Unauthorized: missing or invalid authentication."})
        method = message.get("method")
        if method == "tools/list":
            return self._rpc(rpc_id, result={"tools": [{"name": n, "inputSchema": {}} for n in self.tools]})
        if method == "tools/call":
            params = message.get("params") or {}
            name = params.get("name")
            args = params.get("arguments") or {}
            if name == "capture_thought":
                return self._capture(rpc_id, args.get("content"))
            if name == "search":
                return self._search(rpc_id, args.get("query"))
        return self._rpc(rpc_id, error={"code": -32601, "message": f"Method not found: {method}"})

    def _capture(self, rpc_id, content):
        if content in self.capture_failures:
            return self._rpc(rpc_id, result={"content": [{"type": "text", "text": "Error: embedding failed"}],
                                             "isError": True})
        self._store(content)
        return self._rpc(rpc_id, result={"content": [{"type": "text", "text": "Captured as thought"}]})

    def _search(self, rpc_id, query):
        failure = self.search_failures.get(query)
        if failure == "transport":
            raise TransportError("timed out")
        if failure == "http":
            return Response(502, {"content-type": "text/plain"}, b"Bad Gateway")
        if failure == "jsonrpc":
            return self._rpc(rpc_id, error={"code": -32603, "message": "Internal error"})
        if failure == "isError":
            return self._rpc(rpc_id, result={"content": [{"type": "text", "text": "Search error: match failed"}],
                                             "isError": True})
        corpus_ids = {r["id"] for r in paths.corpus()}
        results = []
        for entry in self.search_results.get(query, []):
            backend_id = self.backend_id_for_fixture(entry) if entry in corpus_ids else entry
            results.append({"id": backend_id, "title": "t", "url": f"https://brain.test/thought/{backend_id}"})
        return self._rpc(rpc_id, result={"content": [{"type": "text", "text": json.dumps({"results": results})}]})

    def _rpc(self, rpc_id, result=None, error=None):
        message = {"jsonrpc": "2.0", "id": rpc_id}
        if error is not None:
            message["error"] = error
        else:
            message["result"] = result
        if self.sse:
            body = f"event: message\ndata: {json.dumps(message)}\n\n".encode("utf-8")
            return Response(200, {"content-type": "text/event-stream"}, body)
        return json_response(message)

    # ---- REST ----------------------------------------------------------
    def _rest(self, request):
        if request.header("apikey") != self.service_role_key:
            return json_response({"message": "Invalid API key", "hint": "check the key"}, 401)
        params = request.query
        if request.method == "HEAD":
            total = len(self.rows)
            return Response(200, {"content-range": f"*/{total}"}, b"")
        if request.method == "GET":
            select = dict(params).get("select")
            if select == "id,content":
                return json_response([{"id": r["id"], "content": r["content"]} for r in self.rows])
            if select == "embedding":
                limit = int(dict(params).get("limit", len(self.rows)))
                out = []
                for r in self.rows[:limit]:
                    value = r["embedding"]
                    if self.embedding_as_text:
                        value = "[" + ",".join(repr(x) for x in value) + "]"
                    out.append({"embedding": value})
                return json_response(out)
            return json_response({"message": f"unsupported select {select}"}, 400)
        if request.method == "DELETE":
            filters = [(k, v) for k, v in params if k == "id"]
            if not filters:
                return json_response({"message": "DELETE requires a WHERE clause"}, 400)
            (_, condition), = filters
            self.rows = [r for r in self.rows if not _matches(r["id"], condition)]
            return Response(204, {}, b"")
        return json_response({"message": "method not allowed"}, 405)


def _matches(row_id, condition):
    if condition == "not.is.null":
        return True
    if condition.startswith("eq."):
        return row_id == condition[3:]
    match = re.fullmatch(r"in\.\((.*)\)", condition)
    if match:
        return row_id in [v.strip('"') for v in match.group(1).split(",") if v]
    raise ValueError(f"unsupported filter {condition}")
