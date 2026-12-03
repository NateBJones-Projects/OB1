"""Consumer over the fake transport and fake OpenRouter."""

import json
import re

import pytest

from harness import consumer
from harness.consumer import Consumer
from harness.types import ConsumerReply, Response, Stop, TransportError
from tests.helpers import env, paths
from tests.helpers.fake_openrouter import PROVIDER, SERVED_MODEL, USAGE, FakeOpenRouter
from tests.helpers.fake_transport import FakeTransport, json_response, refuse


def make(router=None, model=env.CONSUMER_MODEL, settings=None, timeout=11, key=env.OPENROUTER_KEY):
    router = router or FakeOpenRouter()
    transport = FakeTransport()
    router.install(transport)
    return Consumer(key, model, {"max_tokens": 32} if settings is None else settings, transport, timeout), transport, router


def test_U46_prompt_text_equals_the_benchmark_md_block_and_version_is_v1():
    text = (paths.FOLDER / "BENCHMARK.md").read_text(encoding="utf-8")
    block = re.search(r"Use this prompt verbatim.*?```text\n(.*?)\n```", text, re.S).group(1)
    assert consumer.PROMPT_TEXT == block
    assert consumer.PROMPT_VERSION == "ob1-consumer-v1"


def test_U47_check_key_sends_get_key_with_bearer_and_passes_on_200():
    consumer_, transport, _ = make()
    assert consumer_.check_key() is None
    (request,) = transport.requests
    assert (request.method, request.url) == ("GET", env.OPENROUTER_BASE + "/key")
    assert request.header("authorization") == "Bearer " + env.OPENROUTER_KEY
    assert request.timeout == 11


def test_U48_check_key_on_401_stops_with_rows_not_loaded():
    wrong = "sk-or-wrong-9999"
    consumer_, _, _ = make(key=wrong)
    with pytest.raises(Stop) as stop:
        consumer_.check_key()
    assert stop.value.rows_loaded is False
    assert "401" in stop.value.reason
    assert wrong not in stop.value.reason


QUESTION = paths.questions()[0]["question"]


def chat_requests(transport):
    return [r for r in transport.requests if r.url.endswith("/chat/completions")]


def test_U49_decide_sends_model_system_prompt_and_json_user_message():
    consumer_, transport, _ = make()
    evidence = ["café note — one", "second text"]
    consumer_.decide(QUESTION, evidence)
    (request,) = chat_requests(transport)
    body = request.json()
    assert request.method == "POST"
    assert request.header("authorization") == "Bearer " + env.OPENROUTER_KEY
    assert request.timeout == 11
    assert body["model"] == env.CONSUMER_MODEL
    assert body["messages"] == [
        {"role": "system", "content": consumer.PROMPT_TEXT},
        {"role": "user", "content": json.dumps({"question": QUESTION, "evidence": evidence}, ensure_ascii=False)},
    ]


def test_U50_consumer_settings_are_merged_into_the_request_body():
    settings = {"max_tokens": 16, "reasoning": {"effort": "low"}}
    consumer_, transport, _ = make(settings=settings)
    consumer_.decide(QUESTION, ["e"])
    body = chat_requests(transport)[0].json()
    assert body["max_tokens"] == 16
    assert body["reasoning"] == {"effort": "low"}
    assert body["model"] == env.CONSUMER_MODEL


def test_U51_empty_evidence_is_sent_as_an_empty_list():
    consumer_, transport, _ = make()
    consumer_.decide(QUESTION, [])
    user = chat_requests(transport)[0].json()["messages"][1]["content"]
    assert json.loads(user) == {"question": QUESTION, "evidence": []}
    assert user == json.dumps({"question": QUESTION, "evidence": []}, ensure_ascii=False)


def reply_for(content):
    router = FakeOpenRouter(replies={QUESTION: content})
    consumer_, _, _ = make(router=router)
    return consumer_.decide(QUESTION, ["e"])


def test_U52_content_exactly_supported_gives_label_supported():
    assert reply_for("supported") == ConsumerReply("supported", "supported", SERVED_MODEL, PROVIDER, USAGE, None)


def test_U53_content_exactly_insufficient_evidence_gives_that_label():
    assert reply_for("insufficient_evidence") == ConsumerReply(
        "insufficient_evidence", "insufficient_evidence", SERVED_MODEL, PROVIDER, USAGE, None)


def test_U54_leading_space_content_gives_no_label_and_keeps_the_reply():
    content = " supported"
    assert reply_for(content) == ConsumerReply(None, content, SERVED_MODEL, PROVIDER, USAGE, None)


def test_U55_capitalised_content_gives_no_label_and_keeps_the_reply():
    content = "Supported"
    assert reply_for(content) == ConsumerReply(None, content, SERVED_MODEL, PROVIDER, USAGE, None)


def test_U56_trailing_period_content_gives_no_label_and_keeps_the_reply():
    content = "supported."
    assert reply_for(content) == ConsumerReply(None, content, SERVED_MODEL, PROVIDER, USAGE, None)


def test_U57_success_records_exactly_reply_text_model_provider_and_usage():
    consumer_, _, _ = make(FakeOpenRouter(replies={QUESTION: "supported"}))
    reply = consumer_.decide(QUESTION, ["e"])
    assert reply.reply_text == "supported"
    assert reply.served_model == SERVED_MODEL
    assert reply.provider == PROVIDER
    assert reply.usage == USAGE
    assert reply.error_message is None


def error_reply(status, body):
    consumer_, _, _ = make(FakeOpenRouter(errors={QUESTION: (status, body)}))
    return consumer_.decide(QUESTION, ["e"])


def test_U58_error_body_records_only_the_error_message():
    body = {"error": {"message": "Insufficient credits", "code": 402}}
    assert error_reply(402, body) == ConsumerReply(None, None, None, None, None, "Insufficient credits")


def test_U59_extra_body_fields_leave_the_reply_equal_to_the_allowed_fields_alone():
    error_body = {"id": "gen-1", "user_id": "user_x",
                  "error": {"message": "Provider returned error", "code": 502,
                            "metadata": {"raw": "upstream detail", "provider_name": "P"}}}
    assert error_reply(502, error_body) == ConsumerReply(None, None, None, None, None, "Provider returned error")
    ok = reply_for("supported")
    assert ok == ConsumerReply("supported", "supported", SERVED_MODEL, PROVIDER, USAGE, None)
    assert not any("gen-fake-0001" in str(v) or "user_fake" in str(v) for v in vars(ok).values())


def test_U60_transport_error_records_its_message_with_no_label():
    transport = FakeTransport()
    transport.route("POST", env.OPENROUTER_BASE, refuse)
    consumer_ = Consumer(env.OPENROUTER_KEY, env.CONSUMER_MODEL, {}, transport, 11)
    assert consumer_.decide(QUESTION, ["e"]) == ConsumerReply(None, None, None, None, None, "connection refused")


def test_U139_unreadable_chat_body_gives_no_label_and_an_error_message():
    unreadable_bodies = (
        Response(200, {"content-type": "text/html"}, b"<html>upstream proxy page</html>"),
        json_response({"id": "gen-1", "choices": []}),
    )
    for body in unreadable_bodies:
        transport = FakeTransport().route("POST", f"{env.OPENROUTER_BASE}/chat/completions", lambda request, b=body: b)
        client = Consumer(env.OPENROUTER_KEY, env.CONSUMER_MODEL, {"max_tokens": 32}, transport, 11)

        reply = client.decide("q", [])

        assert reply == ConsumerReply(None, None, None, None, None, "unreadable consumer reply (HTTP 200)")
