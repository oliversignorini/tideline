"""``POST {base}/push`` on the Django adapter, ported from sireline's commands tests.

The demo project registers the notes commands in ``settings.TIDELINE["COMMANDS"]``
and answers who may write which scope (docs/protocol.md, "Push").
"""

import json
from typing import Any
from uuid import uuid4

import pytest
from django.test import Client

from demo.models import Note
from tideline_django.models import CommandReceipt
from tideline_django.services import CommandError

pytestmark = pytest.mark.django_db


def _send(body: Any, auth: str | None = "Bearer ann") -> Any:
    headers = {"authorization": auth} if auth else {}
    data = body if isinstance(body, str) else json.dumps(body)
    return Client().post("/tideline/push", data, content_type="application/json", headers=headers)


def _push(*commands: dict[str, Any], scope: str = "a", auth: str = "Bearer ann") -> list[Any]:
    response = _send({"scope": scope, "commands": list(commands)}, auth)
    assert response.status_code == 200, response.content
    results: list[Any] = response.json()["results"]
    assert [r["id"] for r in results] == [c["id"] for c in commands]
    return results


def _create(title: str = "note", note_id: str | None = None) -> dict[str, Any]:
    args = {"id": note_id or str(uuid4()), "title": title}
    return {"id": str(uuid4()), "name": "notes.create", "args": args}


def _rename(note_id: str, title: str, base: int | None = None) -> dict[str, Any]:
    command: dict[str, Any] = {
        "id": str(uuid4()),
        "name": "notes.rename",
        "args": {"id": note_id, "title": title},
    }
    if base is not None:
        command["base_versions"] = [{"kind": "note", "id": note_id, "version": base}]
    return command


def _error(response: Any) -> tuple[int, str]:
    return response.status_code, response.json()["error"]["code"]


def test_an_accepted_command_answers_its_seq_and_result() -> None:
    create = _create("first")

    (receipt,) = _push(create)

    assert receipt == {
        "id": create["id"],
        "status": "accepted",
        "seq": 1,
        "result": {"id": create["args"]["id"]},
    }
    assert Note.objects.get(id=create["args"]["id"]).title == "first"


def test_commands_run_in_order() -> None:
    create = _create("v1")
    note = create["args"]["id"]

    receipts = _push(create, _rename(note, "v2"), _rename(note, "v3"))

    assert [r["seq"] for r in receipts] == [1, 2, 3]
    assert "result" not in receipts[1]
    assert (Note.objects.get(id=note).title, Note.objects.get(id=note).version) == ("v3", 3)


def test_a_replay_gets_its_first_receipt_and_runs_nothing() -> None:
    create = _create("once")
    (first,) = _push(create)

    (again,) = _push({**create, "args": {**create["args"], "title": "twice"}})

    assert again == first
    assert Note.objects.get().title == "once"


def test_a_command_id_from_another_scope_is_in_use() -> None:
    create = _create()
    _push(create)

    (taken,) = _push(create, scope="b", auth="Bearer bob")

    assert (taken["status"], taken["code"]) == ("rejected", "command_id_in_use")
    assert "seq" not in taken and "result" not in taken


def test_an_unknown_command_is_rejected_and_the_rest_still_run() -> None:
    before, after = _create("before"), _create("after")
    unknown = {"id": str(uuid4()), "name": "notes.nope", "args": {}}

    r1, r2, r3 = _push(before, unknown, after)

    assert (r2["status"], r2["code"]) == ("rejected", "unknown_command")
    assert (r1["status"], r3["status"]) == ("accepted", "accepted")


def test_a_stale_base_version_conflicts_and_writes_nothing() -> None:
    create = _create("base")
    note = create["args"]["id"]
    _push(create, _rename(note, "mine", base=1))

    (lost,) = _push(_rename(note, "theirs", base=1))

    assert (lost["status"], lost["code"]) == ("conflicted", "version_conflict")
    assert lost["result"] == {"current": [{"kind": "note", "id": note, "version": 2}]}
    assert Note.objects.get(id=note).title == "mine"


def test_a_base_version_on_a_missing_row_conflicts() -> None:
    (lost,) = _push(_rename(str(uuid4()), "ghost", base=1))

    assert (lost["status"], lost["result"]) == ("conflicted", {"current": []})


def test_without_base_versions_last_write_wins() -> None:
    create = _create("base")
    note = create["args"]["id"]
    _push(create, _rename(note, "mine"))

    (last,) = _push(_rename(note, "last"))

    assert last["status"] == "accepted"
    assert (Note.objects.get(id=note).title, Note.objects.get(id=note).version) == ("last", 3)


def test_a_host_rejection_keeps_its_code_and_is_stored() -> None:
    rename = _rename(str(uuid4()), "nothing there")

    (receipt,) = _push(rename)

    assert (receipt["status"], receipt["code"]) == ("rejected", "not_found")
    assert _push(rename) == [receipt]


def test_bad_args_are_invalid_args() -> None:
    bad = {"id": str(uuid4()), "name": "notes.create", "args": {"id": "not-a-uuid", "title": 1}}

    (receipt,) = _push(bad)

    assert (receipt["status"], receipt["code"]) == ("rejected", "invalid_args")


def test_a_rejected_command_rolls_back_its_writes(settings: Any) -> None:
    settings.TIDELINE = {**settings.TIDELINE, "COMMANDS": {"notes.half": "tests.test_push.half"}}
    half = {"id": str(uuid4()), "name": "notes.half", "args": {}}

    (receipt,) = _push(half)

    assert (receipt["status"], receipt["code"]) == ("conflicted", "half_done")
    assert not Note.objects.exists()


def test_a_crashing_handler_is_internal_error_and_the_batch_goes_on(settings: Any) -> None:
    commands = {**settings.TIDELINE["COMMANDS"], "notes.crash": "tests.test_push.crash"}
    settings.TIDELINE = {**settings.TIDELINE, "COMMANDS": commands}
    crash = {"id": str(uuid4()), "name": "notes.crash", "args": {}}

    r1, r2 = _push(crash, _create("after"))

    assert (r1["status"], r1["code"]) == ("rejected", "internal_error")
    assert r2["status"] == "accepted"
    assert not Note.objects.filter(title="crashed").exists()


def test_a_non_json_result_is_internal_error_and_rolls_back(settings: Any) -> None:
    commands = {**settings.TIDELINE["COMMANDS"], "notes.uuid": "tests.test_push.uuid_result"}
    settings.TIDELINE = {**settings.TIDELINE, "COMMANDS": commands}
    odd = {"id": str(uuid4()), "name": "notes.uuid", "args": {}}

    r1, r2 = _push(odd, _create("after"))

    assert (r1["status"], r1["code"]) == ("rejected", "internal_error")
    assert r2["status"] == "accepted"
    assert not Note.objects.filter(title="uuid").exists()


def uuid_result(user: str, scope: str, args: dict[str, Any]) -> dict[str, Any]:
    note = Note.objects.create(id=uuid4(), scope=scope, title="uuid")
    return {"id": note.id}


def half(user: str, scope: str, args: dict[str, Any]) -> None:
    Note.objects.create(id=uuid4(), scope=scope, title="half")
    raise CommandError("half_done", "Wrote half.", status="conflicted")


def crash(user: str, scope: str, args: dict[str, Any]) -> None:
    Note.objects.create(id=uuid4(), scope=scope, title="crashed")
    raise ZeroDivisionError


# --- Access: the host's hooks decide (docs/protocol.md, "Write access") -------


def test_a_reader_who_cannot_write_is_denied_and_nothing_is_stored() -> None:
    batch = [_create("read-only"), _create("read-only too")]

    denied = _push(*batch, auth="Bearer cat")

    assert {(r["status"], r["code"]) for r in denied} == {("rejected", "permission_denied")}
    assert not Note.objects.exists() and not CommandReceipt.objects.exists()
    firsts = _push(*batch)
    assert _push(*batch, auth="Bearer cat") == firsts


def test_no_user_is_401() -> None:
    assert _error(_send({"scope": "a", "commands": [_create()]}, None)) == (401, "unauthenticated")


def test_a_scope_the_user_cannot_read_is_403() -> None:
    body = {"scope": "a", "commands": [_create()]}

    assert _error(_send(body, "Bearer bob")) == (403, "scope_forbidden")


@pytest.mark.parametrize(
    "body",
    [
        "not json",
        "[]",
        {"scope": "a"},
        {"scope": "a", "commands": []},
        {"scope": "", "commands": [_create()]},
        {"scope": "a", "commands": [_create()], "surprise": 1},
        {"scope": "a", "commands": [{"id": str(uuid4()), "args": {}}]},
        {"scope": "a", "commands": [{**_create(), "name": "Notes.Create"}]},
        {"scope": "a", "commands": [{**_create(), "id": "not-a-uuid"}]},
        {"scope": "a", "commands": [{**_create(), "args": []}]},
        {"scope": "a", "commands": [{**_create(), "base_versions": [{"kind": "note"}]}]},
    ],
)
def test_a_malformed_body_is_400(body: Any) -> None:
    assert _error(_send(body)) == (400, "invalid_request")


def test_too_many_commands_is_413() -> None:
    body = {"scope": "a", "commands": [_create() for _ in range(201)]}

    assert _error(_send(body)) == (413, "batch_too_large")


def test_too_many_bytes_is_413() -> None:
    body = {"scope": "a", "commands": [_create("x" * 1024 * 1024)]}

    assert _error(_send(body)) == (413, "batch_too_large")
    assert not Note.objects.exists()
