"""RestClient over the fake transport and fake brain."""

import pytest

from harness.rest import RestClient
from harness.types import Stop
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_transport import FakeTransport

THOUGHTS = "/rest/v1/thoughts"


def make(url=env.SUPABASE_URL, key=env.SERVICE_ROLE_KEY, brain=None, timeout=9):
    brain = brain or FakeBrain(supabase_url=url, service_role_key=key)
    transport = FakeTransport()
    brain.install(transport)
    return RestClient(url, key, transport, timeout), transport, brain


def test_U32_identifier_is_the_project_ref_for_a_supabase_co_url():
    client, _, _ = make()
    assert client.identifier() == env.PROJECT_REF


def test_U33_identifier_is_host_and_port_for_any_other_url():
    client, _, _ = make(url=env.SELFHOSTED_URL)
    assert client.identifier() == "10.0.0.5:8000"


def test_U34_jwt_key_is_sent_as_apikey_and_bearer():
    client, transport, _ = make(key=env.JWT_LIKE)
    client.count()
    (request,) = transport.requests
    assert request.header("apikey") == env.JWT_LIKE
    assert request.header("authorization") == "Bearer " + env.JWT_LIKE


def test_U35_non_jwt_key_is_sent_only_as_apikey():
    key = "sb_secret_test0001"
    client, transport, _ = make(key=key)
    client.count()
    (request,) = transport.requests
    assert request.header("apikey") == key
    assert request.header("authorization") is None


def test_U152_two_part_key_with_one_dot_is_sent_only_as_apikey():
    key = "sb_secret.test0001"
    client, transport, _ = make(key=key)
    client.count()
    (request,) = transport.requests
    assert request.header("apikey") == key
    assert request.header("authorization") is None


def test_U36_count_reads_total_from_content_range_after_head_with_prefer():
    client, transport, brain = make()
    brain.add_rows(5)
    assert client.count() == 5
    (request,) = transport.requests
    assert request.method == "HEAD"
    assert request.url == env.SUPABASE_URL + THOUGHTS + "?select=id"
    assert request.header("prefer") == "count=exact"


def test_U37_count_reads_zero_from_content_range():
    client, _, _ = make()
    assert client.count() == 0


def test_U38_export_sends_select_id_content_and_returns_the_array_unchanged():
    client, transport, brain = make()
    brain.add_rows(2)
    expected = [{"id": row["id"], "content": row["content"]} for row in brain.rows]
    assert client.export() == expected
    (request,) = transport.requests
    assert request.method == "GET"
    assert request.url == env.SUPABASE_URL + THOUGHTS + "?select=id,content"


def test_U39_embedding_dimensions_counts_a_json_array_embedding():
    client, transport, brain = make(brain=FakeBrain(embedding_as_text=False, dimensions=8))
    brain.add_rows(1)
    assert client.embedding_dimensions() == 8
    (request,) = transport.requests
    assert request.url == env.SUPABASE_URL + THOUGHTS + "?select=embedding&limit=1"


def test_U40_embedding_dimensions_counts_a_pgvector_text_embedding():
    client, _, brain = make(brain=FakeBrain(embedding_as_text=True, dimensions=8))
    brain.add_rows(1)
    assert client.embedding_dimensions() == 8


def test_U41_delete_ids_sends_an_in_filter_naming_exactly_those_ids():
    client, transport, brain = make()
    brain.add_rows(3)
    keep, drop_a, drop_b = [row["id"] for row in brain.rows]
    client.delete_ids([drop_a, drop_b])
    (request,) = transport.requests
    assert request.method == "DELETE"
    assert request.path == THOUGHTS
    assert request.query == [("id", "in.(%s,%s)" % (drop_a, drop_b))]
    assert [row["id"] for row in brain.rows] == [keep]


def test_U42_delete_ids_with_no_ids_raises_without_sending_a_request():
    client, transport, _ = make()
    with pytest.raises(ValueError):
        client.delete_ids([])
    assert transport.requests == []


def test_U43_delete_all_sends_the_not_null_id_filter():
    client, transport, brain = make()
    brain.add_rows(3)
    client.delete_all()
    (request,) = transport.requests
    assert request.method == "DELETE"
    assert request.path == THOUGHTS
    assert request.query == [("id", "not.is.null")]
    assert brain.rows == []


def test_U44_non_2xx_answer_stops_with_status_and_only_the_message():
    client, _, _ = make(brain=FakeBrain(service_role_key="a-different-key"))
    with pytest.raises(Stop) as stop:
        client.export()
    assert "401" in stop.value.reason
    assert "Invalid API key" in stop.value.reason
    assert "check the key" not in stop.value.reason
    assert "hint" not in stop.value.reason


def test_U45_no_recorded_delete_lacks_a_filter_across_every_method():
    client, transport, brain = make()
    brain.add_rows(3)
    ids = [row["id"] for row in brain.rows]
    client.count()
    client.export()
    client.embedding_dimensions()
    client.delete_ids(ids[:2])
    client.delete_all()
    with pytest.raises(ValueError):
        client.delete_ids([])
    deletes = [r for r in transport.requests if r.method == "DELETE"]
    assert len(deletes) == 2
    for request in deletes:
        assert request.path == THOUGHTS
        assert [name for name, _ in request.query if name == "id"], request.url
