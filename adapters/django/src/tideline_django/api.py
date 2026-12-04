"""The protocol's routes as a Ninja API. A host mounts it under its base URL:
``path("tideline/", api.urls)``. THIN: parse, ask the host's hooks, call the selector.

The host decides who may see what, through ``settings.TIDELINE``:

- ``USER``: ``(request) -> user | None``. Defaults to Django's signed-in user.
- ``CAN_READ``: ``(user, scope) -> bool``.
- ``CAN_WRITE``: ``(user, scope) -> bool``, asked once per push.
- ``ROWS``: ``{kind: (scope, ids) -> rows}``, the live rows of each kind (selectors).
- ``COMMANDS``: ``{name: (user, scope, args) -> result | None}``, the command
  registry the host fills (services.Handler).
- ``REDIS_URL``: the stream's broker (``tideline_django.stream``). Unset, a
  write only reaches streams in its own process.

The stream needs ASGI; under WSGI it answers 503 and clients poll.
"""

import json
from collections.abc import Callable
from functools import wraps
from typing import Annotated, Any

from asgiref.sync import iscoroutinefunction, sync_to_async
from django.conf import settings
from django.core.handlers.asgi import ASGIRequest
from django.http import HttpRequest, HttpResponse, JsonResponse, StreamingHttpResponse
from django.utils.module_loading import import_string
from ninja import NinjaAPI, Query, Schema
from ninja.errors import ValidationError
from pydantic import ConfigDict, Field, StringConstraints
from pydantic import ValidationError as PydanticError

from tideline_django import PROTOCOL_HEADER, PROTOCOL_VERSION, selectors, services
from tideline_django.stream import events


class ProtocolError(Exception):
    """A request that fails as a whole (docs/protocol.md, "Errors")."""

    def __init__(
        self, status: int, code: str, message: str, supported: list[int] | None = None
    ) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.supported = status, code, message, supported


def _error_response(exc: ProtocolError) -> JsonResponse:
    error: dict[str, Any] = {"code": exc.code, "message": exc.message}
    if exc.supported:
        error["supported"] = exc.supported
    return JsonResponse({"error": error}, status=exc.status)


def _protocol_refusal(request: HttpRequest) -> JsonResponse | None:
    """The 426 for a request in another protocol version (docs/protocol.md, "Versions"); a
    request without the header is read as version 1."""
    if request.headers.get(PROTOCOL_HEADER, "1") == str(PROTOCOL_VERSION):
        return None
    return _error_response(
        ProtocolError(
            426,
            "protocol_mismatch",
            f"This server speaks tideline protocol {PROTOCOL_VERSION}: update the app.",
            supported=[PROTOCOL_VERSION],
        )
    )


def _versioned(view: Callable[..., Any]) -> Callable[..., Any]:
    """``view``, refusing another protocol version before Ninja runs auth or reads a parameter."""
    if iscoroutinefunction(view):

        async def checked_async(request: HttpRequest, *args: Any, **kwargs: Any) -> Any:
            return _protocol_refusal(request) or await view(request, *args, **kwargs)

        return wraps(view)(checked_async)

    def checked(request: HttpRequest, *args: Any, **kwargs: Any) -> Any:
        return _protocol_refusal(request) or view(request, *args, **kwargs)

    return wraps(view)(checked)


class _TidelineAPI(NinjaAPI):
    """Checks the protocol version in every URL's view, around Ninja: an operation's own
    ``auth=`` replaces the api's, so the check can't ride on Ninja's auth hook."""

    @property
    def urls(self) -> tuple[list[Any], str, str]:
        patterns, app_name, namespace = super().urls
        for pattern in patterns:
            pattern.callback = _versioned(pattern.callback)
        return patterns, app_name, namespace


api = _TidelineAPI(urls_namespace="tideline", docs_url=None)


@api.exception_handler(ProtocolError)
def _protocol_error(request: HttpRequest, exc: ProtocolError) -> HttpResponse:
    return _error_response(exc)


@api.exception_handler(ValidationError)
def _invalid(request: HttpRequest, exc: ValidationError) -> HttpResponse:
    return _protocol_error(request, _malformed())


def _malformed() -> ProtocolError:
    return ProtocolError(400, "invalid_request", "Malformed query.")


def _signed_in(request: HttpRequest) -> Any:
    user = getattr(request, "user", None)
    return user if user is not None and user.is_authenticated else None


def _may_read(user: Any, scope: str) -> None:
    if not import_string(settings.TIDELINE["CAN_READ"])(user, scope):
        raise ProtocolError(403, "scope_forbidden", "You can't read this scope.")


def _user(request: HttpRequest) -> Any:
    """The caller, as the host's ``USER`` hook names them."""
    hooks = settings.TIDELINE
    user = import_string(hooks["USER"])(request) if "USER" in hooks else _signed_in(request)
    if user is None:
        raise ProtocolError(401, "unauthenticated", "Sign in first.")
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
    _may_read(_user(request), query.scope)
    return selectors.changes_since(query.scope, query.since, query.limit, query.epoch)


# docs/protocol.md, "Push", and protocol.schema.json.
MAX_PUSH_COMMANDS = 200
MAX_PUSH_BYTES = 1024 * 1024
_UUID = Annotated[
    str,
    StringConstraints(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"),
]


class _Strict(Schema):
    model_config = ConfigDict(extra="forbid")


class RowRefIn(_Strict):
    kind: str = Field(pattern=r"^[a-z][a-z0-9_]{0,63}$")
    id: _UUID
    version: int = Field(ge=1)


class CommandIn(_Strict):
    id: _UUID
    name: str = Field(max_length=64, pattern=r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$")
    args: dict[str, Any]
    base_versions: list[RowRefIn] = Field(default_factory=list)


class PushIn(_Strict):
    scope: str = Field(min_length=1, max_length=128)
    commands: list[CommandIn] = Field(min_length=1, max_length=MAX_PUSH_COMMANDS)


def _too_large(what: str) -> ProtocolError:
    return ProtocolError(413, "batch_too_large", f"At most {what} per push.")


@api.post("/push")
def push(request: HttpRequest) -> dict[str, Any]:
    # The body is read here, not by Ninja, so its size is checked first.
    user = _user(request)
    # The header stops a large body unread; the length catches one sent without it.
    if int(request.META.get("CONTENT_LENGTH") or 0) > MAX_PUSH_BYTES or (
        len(request.body) > MAX_PUSH_BYTES
    ):
        raise _too_large(f"{MAX_PUSH_BYTES} bytes")
    try:
        body = json.loads(request.body)
    except ValueError:
        raise ProtocolError(400, "invalid_request", "Malformed push body.") from None
    commands = body.get("commands") if isinstance(body, dict) else None
    if isinstance(commands, list) and len(commands) > MAX_PUSH_COMMANDS:
        raise _too_large(f"{MAX_PUSH_COMMANDS} commands")
    try:
        payload = PushIn.model_validate(body)
    except PydanticError:
        raise ProtocolError(400, "invalid_request", "Malformed push body.") from None
    _may_read(user, payload.scope)
    writable = import_string(settings.TIDELINE["CAN_WRITE"])(user, payload.scope)
    results = services.apply_commands(
        user=user,
        scope=payload.scope,
        commands=[c.model_dump() for c in payload.commands],
        writable=writable,
    )
    return {"results": results}


def _stream_scopes(request: HttpRequest) -> list[str]:
    user = _user(request)
    scopes = request.GET.getlist("scope")
    if not scopes or set(request.GET) != {"scope"} or not all(len(s) <= 128 for s in scopes):
        raise ProtocolError(400, "invalid_request", "Malformed stream query.")
    for scope in scopes:
        _may_read(user, scope)
    return scopes


@api.get("/stream")
async def stream(request: HttpRequest) -> HttpResponse:
    # The hooks may touch the database, which async code can't.
    scopes = await sync_to_async(_stream_scopes)(request)
    if not isinstance(request, ASGIRequest):
        # A held-open stream would take a sync worker for its whole life:
        # answer "down" and the client polls (docs/protocol.md, "Stream").
        raise ProtocolError(503, "stream_unavailable", "The stream needs ASGI: poll.")
    response = StreamingHttpResponse(events(scopes), content_type="text/event-stream")
    response["Cache-Control"] = "no-cache"
    # Tells a reverse proxy not to buffer it (keel's footgun 2).
    response["X-Accel-Buffering"] = "no"
    return response
