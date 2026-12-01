"""A stand-in for ``POST {base}/push`` so the conformance suite can write notes.

shortcut: no receipts, replays, version checks, write permission or body
validation (a replayed create or a malformed body is a 500); #19 ports
sireline's commands app into the adapter and this file goes.
"""

import json
from collections.abc import Callable
from typing import Any

from django.http import HttpRequest, JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from demo import hooks, services

COMMANDS: dict[str, Callable[..., int]] = {
    "notes.create": lambda scope, a: services.create_note(
        scope=scope, note_id=a["id"], title=a["title"]
    ),
    "notes.rename": lambda scope, a: services.rename_note(
        scope=scope, note_id=a["id"], title=a["title"]
    ),
    "notes.delete": lambda scope, a: services.delete_note(scope=scope, note_id=a["id"]),
}


def _error(status: int, code: str) -> JsonResponse:
    return JsonResponse({"error": {"code": code, "message": code}}, status=status)


def _run(scope: str, command: dict[str, Any]) -> dict[str, Any]:
    receipt = {"id": command["id"]}
    handler = COMMANDS.get(command["name"])
    if handler is None:
        return {**receipt, "status": "rejected", "code": "unknown_command"}
    try:
        seq = handler(scope, command["args"])
    except services.NotFound:
        return {**receipt, "status": "rejected", "code": "not_found"}
    return {**receipt, "status": "accepted", "seq": seq}


@csrf_exempt
@require_POST
def push(request: HttpRequest) -> JsonResponse:
    user = hooks.user(request)
    if user is None:
        return _error(401, "unauthenticated")
    body = json.loads(request.body)
    if not hooks.can_read(user, body["scope"]):
        return _error(403, "scope_forbidden")
    return JsonResponse({"results": [_run(body["scope"], c) for c in body["commands"]]})
