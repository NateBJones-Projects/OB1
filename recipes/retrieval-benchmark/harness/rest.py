"""Supabase REST access to the thoughts table: count, export, filtered deletes (research R4)."""

from __future__ import annotations

import json
from typing import List
from urllib.parse import urlsplit

from .types import Stop


class RestClient:
    def __init__(self, supabase_url, service_role_key, transport, timeout):
        self.supabase_url = supabase_url
        self.service_role_key = service_role_key
        self.transport = transport
        self.timeout = timeout

    def _send(self, method, query, extra=None):
        headers = {"apikey": self.service_role_key}
        if len(self.service_role_key.split(".")) == 3:
            headers["authorization"] = "Bearer " + self.service_role_key
        headers.update(extra or {})
        url = self.supabase_url + "/rest/v1/thoughts?" + query
        response = self.transport(method, url, headers, None, self.timeout)
        if not 200 <= response.status < 300:
            raise Stop("Supabase REST answered %d%s" % (response.status, _message(response)), False)
        return response

    def identifier(self) -> str:
        parts = urlsplit(self.supabase_url)
        if parts.hostname.endswith(".supabase.co"):
            return parts.hostname.split(".")[0]
        return parts.netloc

    def count(self) -> int:
        response = self._send("HEAD", "select=id", {"prefer": "count=exact"})
        return int(response.headers["content-range"].split("/")[1])

    def export(self) -> List[dict]:
        return json.loads(self._send("GET", "select=id,content").body.decode("utf-8"))

    def embedding_dimensions(self) -> int:
        rows = json.loads(self._send("GET", "select=embedding&limit=1").body.decode("utf-8"))
        vector = rows[0]["embedding"]
        if isinstance(vector, str):
            vector = json.loads(vector)
        return len(vector)

    def delete_ids(self, ids) -> None:
        if not ids:
            raise ValueError("delete_ids needs at least one id")
        self._send("DELETE", "id=in.(%s)" % ",".join(ids))

    def delete_all(self) -> None:
        self._send("DELETE", "id=not.is.null")


def _message(response):
    """The body's `message` field, if any, as ': <message>'; no other body field."""
    try:
        message = json.loads(response.body.decode("utf-8")).get("message")
    except (ValueError, AttributeError):
        return ""
    return ": %s" % message if isinstance(message, str) else ""
