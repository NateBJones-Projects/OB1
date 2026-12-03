"""RestClient over the fake transport and fake brain."""

import pytest

from harness.rest import RestClient
from harness.types import Stop, TransportError
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_transport import FakeTransport, json_response

THOUGHTS = "/rest/v1/thoughts"


def make(url=env.SUPABASE_URL, key=env.SERVICE_ROLE_KEY, brain=None, timeout=9):
    brain = brain or FakeBrain(supabase_url=url, service_role_key=key)
    transport = FakeTransport()
    brain.install(transport)
    return RestClient(url, key, transport, timeout), transport, brain


def test_U32_identifier_is_the_project_ref_for_a_supabase_co_url():
    client, _, _ = make()
    assert client.identifier() == env.PROJECT_REF
