"""Supabase REST access to the thoughts table: count, export, filtered deletes (research R4)."""

from __future__ import annotations

from typing import List
from urllib.parse import urlsplit


class RestClient:
    def __init__(self, supabase_url, service_role_key, transport, timeout):
        self.supabase_url = supabase_url
        self.service_role_key = service_role_key
        self.transport = transport
        self.timeout = timeout

    def identifier(self) -> str:
        parts = urlsplit(self.supabase_url)
        if parts.hostname.endswith(".supabase.co"):
            return parts.hostname.split(".")[0]
        return parts.netloc

    def count(self) -> int:
        raise NotImplementedError("RestClient.count")

    def export(self) -> List[dict]:
        raise NotImplementedError("RestClient.export")

    def embedding_dimensions(self) -> int:
        raise NotImplementedError("RestClient.embedding_dimensions")

    def delete_ids(self, ids) -> None:
        raise NotImplementedError("RestClient.delete_ids")

    def delete_all(self) -> None:
        raise NotImplementedError("RestClient.delete_all")
