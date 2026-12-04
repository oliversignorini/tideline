"""``GET {base}/pull`` on the Django adapter, ported from sireline's sync tests.

The demo project's notes stand in for a host app: its services write through
``record_change`` and its hooks answer who may read which scope (docs/protocol.md, "Pull").
"""

from typing import Any
from uuid import uuid4

import pytest
from django.db import transaction
from django.test import Client

from demo import services as notes
from demo.models import Note
from tideline_django.models import Change
from tideline_django.services import record_change

pytestmark = pytest.mark.django_db


def _pull(scope: str = "a", auth: str | None = "Bearer ann", **query: Any) -> Any:
    headers = {"authorization": auth} if auth else {}
    return Client().get("/tideline/pull", {"scope": scope, **query}, headers=headers)


def _ok(scope: str = "a", **query: Any) -> dict[str, Any]:
    response = _pull(scope, **query)
    assert response.status_code == 200, response.content
    body: dict[str, Any] = response.json()
    return body


def _ids(refs: list[dict[str, Any]]) -> set[str]:
    return {ref["id"] for ref in refs}


def _note(title: str, scope: str = "a") -> str:
    note_id = str(uuid4())
    notes.create_note(scope=scope, note_id=note_id, title=title)
    return note_id


def test_a_bootstrap_returns_every_row_at_its_current_state() -> None:
    one, two = _note("one"), _note("two")

    body = _ok()

    assert body["scope"] == "a"
    assert {(r["kind"], r["id"], r["version"]) for r in body["rows"]} == {
        ("note", one, 1),
        ("note", two, 1),
    }
    assert {r["data"]["title"] for r in body["rows"]} == {"one", "two"}
    assert (body["seq"], body["has_more"], body["reset"], body["deleted"]) == (2, False, False, [])
    assert body["epoch"]


def test_a_pull_since_returns_only_what_changed() -> None:
    _note("old")
    first = _ok()
    new = _note("new")

    body = _ok(since=first["seq"], epoch=first["epoch"])

    assert _ids(body["rows"]) == {new}
    assert body["seq"] == first["seq"] + 1


def test_nothing_changed_keeps_since_as_seq() -> None:
    _note("one")
    first = _ok()

    body = _ok(since=first["seq"], epoch=first["epoch"])

    assert (body["rows"], body["deleted"], body["seq"]) == ([], [], first["seq"])


def test_a_row_changed_several_times_appears_once_at_its_current_version() -> None:
    note = _note("v1")
    notes.rename_note(scope="a", note_id=note, title="v2")
    notes.rename_note(scope="a", note_id=note, title="v3")

    (row,) = _ok()["rows"]

    assert (row["id"], row["version"], row["data"]) == (note, 3, {"title": "v3"})


def test_a_delete_is_a_tombstone_at_its_version() -> None:
    note = _note("doomed")
    first = _ok()
    notes.delete_note(scope="a", note_id=note)

    for query in ({}, {"since": first["seq"], "epoch": first["epoch"]}):
        body = _ok(**query)
        assert body["rows"] == []
        assert body["deleted"] == [{"kind": "note", "id": note, "version": 2}]


def test_a_tombstone_names_the_delete_even_on_an_earlier_page() -> None:
    # The page stops at the rename, but the row is already gone: its tombstone
    # carries the delete's version, as the row's current state would.
    note = _note("v1")
    notes.rename_note(scope="a", note_id=note, title="v2")
    notes.delete_note(scope="a", note_id=note)

    body = _ok(limit=2)

    assert body["deleted"] == [{"kind": "note", "id": note, "version": 3}]


def test_pages_follow_seq_without_losing_a_change() -> None:
    made = {_note(f"n{i}") for i in range(5)}

    first = _ok(limit=2)
    second = _ok(since=first["seq"], epoch=first["epoch"], limit=2)
    third = _ok(since=second["seq"], epoch=second["epoch"], limit=2)

    assert (first["has_more"], second["has_more"], third["has_more"]) == (True, True, False)
    assert _ids(first["rows"]) | _ids(second["rows"]) | _ids(third["rows"]) == made


def test_a_limit_over_the_cap_is_read_as_the_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    from tideline_django import selectors

    monkeypatch.setattr(selectors, "MAX_LIMIT", 2)
    for i in range(3):
        _note(f"n{i}")

    body = _ok(limit=10)

    assert (len(body["rows"]), body["has_more"]) == (2, True)


def test_since_past_the_last_seq_resets_from_zero() -> None:
    note = _note("kept")
    first = _ok()

    body = _ok(since=first["seq"] + 500, epoch=first["epoch"])

    assert body["reset"] is True
    assert (_ids(body["rows"]), body["seq"]) == ({note}, first["seq"])
    assert _ok(since=first["seq"], epoch=first["epoch"])["reset"] is False


@pytest.mark.parametrize("epoch", ["stale", None])
def test_a_stale_or_missing_epoch_resets(epoch: str | None) -> None:
    note = _note("one")
    first = _ok()
    query = {"since": first["seq"], **({"epoch": epoch} if epoch else {})}

    body = _ok(**query)

    assert body["reset"] is True
    assert (_ids(body["rows"]), body["epoch"]) == ({note}, first["epoch"])


def test_a_bootstrap_never_resets() -> None:
    _note("one")

    assert _ok(epoch="stale")["reset"] is False


def test_a_reseed_that_writes_more_changes_moves_the_epoch() -> None:
    # The data is replaced and the new log runs past the client's seq: only
    # the epoch can tell its copy is stale.
    stale = _note("stale")
    first = _ok()
    Change.objects.filter(scope="a").delete()
    Note.objects.filter(scope="a").delete()
    fresh = {_note(f"n{i}") for i in range(3)}

    body = _ok(since=first["seq"], epoch=first["epoch"])

    assert body["reset"] is True
    assert body["epoch"] != first["epoch"]
    assert _ids(body["rows"]) == fresh and stale not in _ids(body["rows"])


def test_a_bumped_epoch_resets_a_client_at_the_last_seq() -> None:
    # D9: who may see what changed, so every client of the scope starts over.
    from tideline_django.services import bump_epoch

    note = _note("one")
    first = _ok()
    bump_epoch(scope="a")

    body = _ok(since=first["seq"], epoch=first["epoch"])

    assert body["reset"] is True
    assert body["epoch"] != first["epoch"]
    assert (_ids(body["rows"]), body["seq"]) == ({note}, first["seq"])
    assert _ok(since=body["seq"], epoch=body["epoch"])["reset"] is False


def test_an_empty_scope_still_has_an_epoch() -> None:
    body = _ok()

    assert (body["seq"], body["rows"], body["has_more"]) == (0, [], False)
    assert body["epoch"]


def test_each_scope_has_its_own_sequence() -> None:
    _note("theirs", scope="b")
    _note("theirs too", scope="b")
    mine = _note("mine")

    body = _ok()

    assert (_ids(body["rows"]), body["seq"]) == ({mine}, 1)


@pytest.mark.django_db(transaction=True)
def test_record_change_outside_a_transaction_is_refused() -> None:
    # The counter row's lock orders commits; taken outside a transaction it
    # would be released before the row it numbers is written.
    with pytest.raises(RuntimeError):
        record_change(scope="a", kind="note", object_id=uuid4(), version=1)


def test_record_change_numbers_changes_in_order() -> None:
    with transaction.atomic():
        seqs = [
            record_change(scope="z", kind="note", object_id=uuid4(), version=1).seq
            for _ in range(3)
        ]

    assert seqs == [1, 2, 3]


# --- Access: the host's hooks decide (docs/protocol.md, "Errors") -------------


def _error(response: Any) -> tuple[int, str]:
    return response.status_code, response.json()["error"]["code"]


def test_no_user_is_401() -> None:
    assert _error(_pull(auth=None)) == (401, "unauthenticated")
    assert _error(_pull(auth="Bearer nobody")) == (401, "unauthenticated")


def test_a_scope_the_user_cannot_read_is_403() -> None:
    assert _error(_pull("b")) == (403, "scope_forbidden")
    assert _error(_pull("a", auth="Bearer bob")) == (403, "scope_forbidden")


def test_a_reader_reads_both_scopes() -> None:
    mine, theirs = _note("ann's"), _note("bob's", scope="b")

    for scope, note in (("a", mine), ("b", theirs)):
        assert _ids(_pull(scope, auth="Bearer cat").json()["rows"]) == {note}


@pytest.mark.parametrize(
    "query",
    [
        {"since": "x"},
        {"since": -1},
        {"since": 2**63},
        {"limit": 0},
        {"limit": "many"},
        {"epoch": ""},
        {"surprise": "1"},
    ],
)
def test_a_malformed_query_is_400(query: dict[str, Any]) -> None:
    assert _error(_pull(**query)) == (400, "invalid_request")


@pytest.mark.parametrize("query", [{}, {"scope": ""}])
def test_a_missing_scope_is_400(query: dict[str, Any]) -> None:
    response = Client().get("/tideline/pull", query, headers={"authorization": "Bearer ann"})

    assert _error(response) == (400, "invalid_request")


@pytest.mark.parametrize("query", [{"scope": "a"}, {"scope": "a", "since": "x"}, {}])
def test_another_protocol_version_is_426_before_anything_else(query: dict[str, Any]) -> None:
    """Checked before sign-in and before the query is read (docs/protocol.md, "Versions")."""
    response = Client().get("/tideline/pull", query, headers={"tideline-protocol": "2"})

    assert response.status_code == 426
    assert response.json()["error"] == {
        "code": "protocol_mismatch",
        "message": "This server speaks tideline protocol 1: update the app.",
        "supported": [1],
    }


@pytest.mark.parametrize(
    ("method", "path"), [("get", "/tideline/stream"), ("post", "/tideline/push")]
)
def test_another_protocol_version_is_426_on_every_route(method: str, path: str) -> None:
    response = getattr(Client(), method)(path, headers={"tideline-protocol": "2"})

    assert _error(response) == (426, "protocol_mismatch")


def test_a_route_with_its_own_auth_still_checks_the_version() -> None:
    """Ninja lets an operation's ``auth=`` replace the api's: the check must not ride on it."""
    from django.test import RequestFactory

    from tideline_django.api import api

    extended = type(api)(urls_namespace="extended")

    @extended.get("/open", auth=None)
    def _open(request: Any) -> dict[str, bool]:
        return {"ok": True}

    view = next(p.callback for p in extended.urls[0] if str(p.pattern) == "open")
    response = view(RequestFactory().get("/open", headers={"tideline-protocol": "2"}))

    assert response.status_code == 426
    assert view(RequestFactory().get("/open")).status_code == 200
