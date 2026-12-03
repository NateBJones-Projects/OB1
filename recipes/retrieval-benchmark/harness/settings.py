"""Credentials from the environment or a mode-600 env file (spec FR-012)."""

from __future__ import annotations

from .types import Credentials


def load_credentials(environ, env_file) -> Credentials:
    raise NotImplementedError("settings.load_credentials")


def validate_revision(value) -> str:
    raise NotImplementedError("settings.validate_revision")
