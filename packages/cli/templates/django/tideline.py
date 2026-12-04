"""tideline's hooks (settings.TIDELINE), written by ``tideline init``. This
file is yours: fill the three hooks, then add each synced kind to ``ROWS``
and each command to ``COMMANDS`` in settings. Until a hook is filled it
refuses, so nothing syncs by accident."""

from collections.abc import Iterable
from typing import Any
from uuid import UUID

from django.http import HttpRequest
from tideline_django.services import CommandError


def user(request: HttpRequest) -> Any | None:
    """Who is calling? None answers 401."""
    # TODO: your app's sign-in. Django's own session user is:
    #   return request.user if request.user.is_authenticated else None
    return None


def can_read(user: Any, scope: str) -> bool:
    """May this user sync this scope (an org, a project, named by its id)?"""
    # TODO: ask your app's own permissions.
    return False


def can_write(user: Any, scope: str) -> bool:
    """May they write to it? Asked once per push; each command still decides
    per row."""
    # TODO: ask your app's own permissions.
    return False


def item_rows(scope: str, ids: list[UUID]) -> Iterable[dict[str, Any]]:
    """The example kind's rows in a scope, as the browser keeps them:
    ``{"id", "version", "data"}``. An id left out is a deleted row."""
    # TODO: your model's rows; its writes call record_change() (tideline_django.services).
    return []


def create_item(user: Any, scope: str, args: dict[str, Any]) -> None:
    """The example command (the web app's lib/tideline/client.tsx). Refuses
    until written: call your service, which calls record_change()."""
    raise CommandError("not_implemented", "Write create_item in __HOOKS_FILE__.")
