"""The protocol's routes as a Ninja API. A host mounts it under its base URL:
``path("tideline/", api.urls)``. THIN: parse, ask the host's hooks, call the selector.

The host decides who may see what, through ``settings.TIDELINE``:

- ``USER``: ``(request) -> user | None``. Defaults to Django's signed-in user.
- ``CAN_READ``: ``(user, scope) -> bool``.
- ``ROWS``: ``{kind: (scope, ids) -> rows}``, the live rows of each kind (selectors).
"""

from typing import Any

from django.conf import settings
from django.http import HttpRequest, HttpResponse
from django.utils.module_loading import import_string
from ninja import NinjaAPI, Query, Schema
from ninja.errors import ValidationError
from pydantic import Field

from tideline_django import selectors

api = NinjaAPI(urls_namespace="tideline", docs_url=None)


class ProtocolError(Exception):
    """A request that fails as a whole (docs/protocol.md, "Errors")."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


@api.exception_handler(ProtocolError)
def _protocol_error(request: HttpRequest, exc: ProtocolError) -> HttpResponse:
    body = {"error": {"code": exc.code, "message": exc.message}}
    return api.create_response(request, body, status=exc.status)


@api.exception_handler(ValidationError)
def _invalid(request: HttpRequest, exc: ValidationError) -> HttpResponse:
    return _protocol_error(request, _malformed())


def _malformed() -> ProtocolError:
    return ProtocolError(400, "invalid_request", "Malformed query.")


def _signed_in(request: HttpRequest) -> Any:
    user = getattr(request, "user", None)
    return user if user is not None and user.is_authenticated else None


def _reader(request: HttpRequest, scope: str) -> Any:
    """The caller, once the host says they may read ``scope``."""
    hooks = settings.TIDELINE
    user = import_string(hooks["USER"])(request) if "USER" in hooks else _signed_in(request)
    if user is None:
        raise ProtocolError(401, "unauthenticated", "Sign in first.")
    if not import_string(hooks["CAN_READ"])(user, scope):
        raise ProtocolError(403, "scope_forbidden", "You can't read this scope.")
    return user


class PullQuery(Schema):
    scope: str = Field(min_length=1, max_length=128)
    # The change log's bigint: past it is malformed, not a reset.
    since: int = Field(default=0, ge=0, le=2**63 - 1)
    epoch: str | None = Field(default=None, min_length=1, max_length=64)
    # Over the cap is read as the cap, not refused (selectors.changes_since).
    limit: int = Field(default=selectors.DEFAULT_LIMIT, ge=1)


@api.get("/pull")
def pull(request: HttpRequest, query: Query[PullQuery]) -> dict[str, Any]:
    # Ninja drops parameters it doesn't know; the protocol's schema refuses them.
    if not set(request.GET) <= PullQuery.model_fields.keys():
        raise _malformed()
    _reader(request, query.scope)
    return selectors.changes_since(query.scope, query.since, query.limit, query.epoch)
