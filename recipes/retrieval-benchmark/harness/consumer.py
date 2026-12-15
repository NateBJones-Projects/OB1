"""The fixed-prompt consumer ob1-consumer-v1 through OpenRouter (research R5)."""

from __future__ import annotations

import json

from .types import ConsumerReply, Stop, TransportError

BASE = "https://openrouter.ai/api/v1"
LABELS = ("supported", "insufficient_evidence")
PROMPT_VERSION = "ob1-consumer-v1"
# BENCHMARK.md's prompt block, verbatim.
PROMPT_TEXT = """Decide whether the evidence supports a complete answer to the question.
Your input has a question and an evidence array in retrieval order.
Use only the evidence in that array. Do not retrieve more information or call tools.

Return exactly one label:
supported — The evidence supports every required part of the answer in the
question's scope. Use a replacement decision when the evidence clearly establishes it.
insufficient_evidence — A required fact is missing, out of scope, ambiguous,
or subject to unresolved conflict. Use this label when the array is empty."""


class Consumer:
    def __init__(self, api_key, model, settings, transport, timeout):
        self.api_key = api_key
        self.model = model
        self.settings = settings
        self.transport = transport
        self.timeout = timeout

    def check_key(self) -> None:
        response = self.transport("GET", BASE + "/key", {"authorization": "Bearer " + self.api_key}, None, self.timeout)
        if response.status != 200:
            raise Stop("OpenRouter key check answered %d" % response.status, False)

    def decide(self, question, evidence) -> ConsumerReply:
        user = json.dumps({"question": question, "evidence": evidence}, ensure_ascii=False)
        body = dict(self.settings)
        body["model"] = self.model
        body["messages"] = [
            {"role": "system", "content": PROMPT_TEXT},
            {"role": "user", "content": user},
        ]
        headers = {"authorization": "Bearer " + self.api_key, "content-type": "application/json"}
        try:
            response = self.transport("POST", BASE + "/chat/completions", headers, json.dumps(body).encode("utf-8"), self.timeout)
        except TransportError as err:
            return ConsumerReply(None, None, None, None, None, str(err))
        unreadable = ConsumerReply(None, None, None, None, None, "unreadable consumer reply (HTTP %d)" % response.status)
        try:
            answer = json.loads(response.body.decode("utf-8"))
        except ValueError:
            return unreadable
        if "error" in answer:
            return ConsumerReply(None, None, None, None, None, answer["error"]["message"])
        try:
            content = answer["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            return unreadable
        label = content if content in LABELS else None
        return ConsumerReply(label, content, answer.get("model"), answer.get("provider"), answer.get("usage"), None)
