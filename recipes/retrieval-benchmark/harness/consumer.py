"""The fixed-prompt consumer ob1-consumer-v1 through OpenRouter (research R5)."""

from __future__ import annotations

from .types import ConsumerReply

PROMPT_VERSION = "ob1-consumer-v1"
PROMPT_TEXT = None  # BENCHMARK.md's prompt block, verbatim (filled test-first, U46)


class Consumer:
    def __init__(self, api_key, model, settings, transport, timeout):
        self.api_key = api_key
        self.model = model
        self.settings = settings
        self.transport = transport
        self.timeout = timeout

    def check_key(self) -> None:
        raise NotImplementedError("Consumer.check_key")

    def decide(self, question, evidence) -> ConsumerReply:
        raise NotImplementedError("Consumer.decide")
