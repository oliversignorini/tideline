"""The demo's answers to the adapter's hooks (settings.TIDELINE), and its
command registry. Users are bearer tokens: ann reads and writes a, bob reads
and writes b, cat only reads both."""

from collections.abc import Callable, Iterable
from typing import Any
from uuid import UUID

from django.http import HttpRequest

from demo import services
from demo.models import Note
from tideline_django.services import CommandError

READS = {"ann": {"a"}, "bob": {"b"}, "cat": {"a", "b"}}
WRITES = {"ann": {"a"}, "bob": {"b"}}


def user(request: HttpRequest) -> str | None:
    token = request.headers.get("authorization", "").removeprefix("Bearer ")
    return token if token in READS else None


def can_read(user: str, scope: str) -> bool:
    return scope in READS[user]


def can_write(user: str, scope: str) -> bool:
    return scope in WRITES.get(user, set())


def note_rows(scope: str, ids: list[UUID]) -> Iterable[dict[str, Any]]:
    for note in Note.objects.filter(scope=scope, id__in=ids):
        yield {"id": note.id, "version": note.version, "data": {"title": note.title}}


# --- Commands (docs/protocol.md, "Conformance") ------------------------------


def _id(args: dict[str, Any]) -> str:
    try:
        return str(UUID(args["id"]))
    except (KeyError, TypeError, ValueError):
        raise CommandError("invalid_args", "Needs a note id.") from None


def _title(args: dict[str, Any]) -> str:
    if not isinstance(args.get("title"), str):
        raise CommandError("invalid_args", "Needs a title.")
    return str(args["title"])


def _not_found(write: Callable[[], int]) -> None:
    try:
        write()
    except services.NotFound:
        raise CommandError("not_found", "No such note.") from None


def create_note(user: str, scope: str, args: dict[str, Any]) -> dict[str, Any]:
    note_id = _id(args)
    services.create_note(scope=scope, note_id=note_id, title=_title(args))
    return {"id": note_id}


def rename_note(user: str, scope: str, args: dict[str, Any]) -> None:
    note_id, title = _id(args), _title(args)
    _not_found(lambda: services.rename_note(scope=scope, note_id=note_id, title=title))


def delete_note(user: str, scope: str, args: dict[str, Any]) -> None:
    note_id = _id(args)
    _not_found(lambda: services.delete_note(scope=scope, note_id=note_id))
