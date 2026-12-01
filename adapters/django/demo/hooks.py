"""The demo's answers to the adapter's hooks (settings.TIDELINE). Users are
bearer tokens: ann reads a, bob reads b, cat reads both."""

from collections.abc import Iterable
from typing import Any
from uuid import UUID

from django.http import HttpRequest

from demo.models import Note

READS = {"ann": {"a"}, "bob": {"b"}, "cat": {"a", "b"}}


def user(request: HttpRequest) -> str | None:
    token = request.headers.get("authorization", "").removeprefix("Bearer ")
    return token if token in READS else None


def can_read(user: str, scope: str) -> bool:
    return scope in READS[user]


def note_rows(scope: str, ids: list[UUID]) -> Iterable[dict[str, Any]]:
    for note in Note.objects.filter(scope=scope, id__in=ids):
        yield {"id": note.id, "version": note.version, "data": {"title": note.title}}
