"""A fake OpenRouter: GET /api/v1/key and POST /api/v1/chat/completions.

By default each question gets the outcome Danny's contract observations report
for its case, so a full fake run mirrors the contract input.
"""

import json
from dataclasses import dataclass, field
from typing import Dict, List

from . import env, paths
from .fake_transport import FakeTransport, json_response

SERVED_MODEL = "anthropic/claude-test-20261201"
PROVIDER = "FakeProvider"
USAGE = {"prompt_tokens": 120, "completion_tokens": 3, "total_tokens": 123}


@dataclass
class FakeOpenRouter:
    key: str = env.OPENROUTER_KEY
    base: str = env.OPENROUTER_BASE
    replies: Dict[str, str] = field(default_factory=dict)  # question text -> content
    errors: Dict[str, dict] = field(default_factory=dict)  # question text -> (status, body)
    key_status: int = 200
    calls: List[dict] = field(default_factory=list)  # parsed chat request bodies

    def __post_init__(self):
        by_case = paths.contract_cases()
        for q in paths.questions():
            self.replies.setdefault(q["question"], by_case[q["case_id"]]["reported_outcome"])

    def install(self, transport: FakeTransport):
        transport.route("GET", f"{self.base}/key", self._key)
        transport.route("POST", f"{self.base}/chat/completions", self._chat)
        return self

    def _authorized(self, request):
        return request.header("authorization") == f"Bearer {self.key}"

    def _key(self, request):
        if not self._authorized(request):
            return json_response({"error": {"message": "No auth credentials found", "code": 401}}, 401)
        if self.key_status != 200:
            return json_response({"error": {"message": "key check failed", "code": self.key_status}}, self.key_status)
        return json_response({"data": {"label": "sk-or-…0001", "usage": 0, "limit": None}})

    def _chat(self, request):
        if not self._authorized(request):
            return json_response({"error": {"message": "No auth credentials found", "code": 401}}, 401)
        body = request.json()
        self.calls.append(body)
        user = json.loads(body["messages"][-1]["content"])
        question = user["question"]
        if question in self.errors:
            status, error_body = self.errors[question]
            return json_response(error_body, status)
        return json_response({
            "id": "gen-fake-0001",
            "provider": PROVIDER,
            "model": SERVED_MODEL,
            "object": "chat.completion",
            "user_id": "user_fake",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": self.replies[question]}}],
            "usage": dict(USAGE),
        })
