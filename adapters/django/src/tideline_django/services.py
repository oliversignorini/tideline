"""Writes: the change log, called by every host service that changes a synced
row inside that service's own transaction, and the push pipeline that runs
the host's commands (docs/protocol.md, "Push")."""

import json
import logging
from collections.abc import Callable
from typing import Any, Literal
from uuid import UUID

from django.conf import settings
from django.db import IntegrityError, InterfaceError, OperationalError, connection, transaction
from django.utils.module_loading import import_string

from tideline_django import stream
from tideline_django.models import Change, CommandReceipt, SyncCounter

logger = logging.getLogger(__name__)

_COUNTER = SyncCounter._meta.db_table
# One statement takes the next number and locks the scope's counter row until
# the caller commits. Postgres and SQLite (3.35+) both run it.
_NEXT_SEQ = (
    f"INSERT INTO {_COUNTER} (scope, last_seq, epoch_bumps) VALUES (%s, 1, 0) "
    f"ON CONFLICT (scope) DO UPDATE SET last_seq = {_COUNTER}.last_seq + 1 "
    "RETURNING last_seq"
)
# Takes the scope's counter lock without numbering anything.
_HOLD_SCOPE = (
    f"INSERT INTO {_COUNTER} (scope, last_seq, epoch_bumps) VALUES (%s, 0, 0) "
    f"ON CONFLICT (scope) DO UPDATE SET last_seq = {_COUNTER}.last_seq"
)
_BUMP_EPOCH = (
    f"INSERT INTO {_COUNTER} (scope, last_seq, epoch_bumps) VALUES (%s, 0, 1) "
    f"ON CONFLICT (scope) DO UPDATE SET epoch_bumps = {_COUNTER}.epoch_bumps + 1"
)


def record_change(*, scope: str, kind: str, object_id: UUID | str, version: int) -> Change:
    """Number one change to ``kind``/``object_id``, now at ``version`` (a delete
    too: the row is gone, so its tombstone takes the version from here). Call it
    last in the writing service's ``atomic()`` block: it holds the scope's
    counter lock until that transaction commits."""
    # shortcut: the default database only; take a `using` when a host syncs from another.
    if not transaction.get_connection().in_atomic_block:
        raise RuntimeError("record_change must run inside the writing service's transaction")
    with connection.cursor() as cursor:
        cursor.execute(_NEXT_SEQ, [scope])
        (seq,) = cursor.fetchone()
    stream.notify(scope)
    return Change.objects.create(
        scope=scope, seq=seq, kind=kind, object_id=object_id, version=version
    )


def bump_epoch(*, scope: str) -> None:
    """Start every client of ``scope`` over (D9). Call it when who may see what
    in the scope changes (v1 has no per-row retroactive removal), and after
    restoring the scope's data from a backup: a restore brings back the same
    change log, so the epoch cannot move by itself. Without the bump, only a
    client whose ``since`` is past the restored last ``seq`` resets, and only
    until new writes pass it; the rest keep a diverged copy."""
    with connection.cursor() as cursor:
        cursor.execute(_BUMP_EPOCH, [scope])
    stream.notify(scope)


# --- Push ------------------------------------------------------------------

# A host command: ``(user, scope, args) -> result | None``, run inside the
# command's transaction. It writes through the host's services (each calling
# ``record_change``) and raises ``CommandError`` to refuse.
Handler = Callable[[Any, str, dict[str, Any]], dict[str, Any] | None]


class CommandError(Exception):
    """Raised by a host command to answer ``rejected`` (or ``conflicted``) with
    the host's own code. Its writes roll back."""

    def __init__(
        self,
        code: str,
        message: str = "",
        status: Literal["rejected", "conflicted"] = "rejected",
    ) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def receipt_json(receipt: CommandReceipt) -> dict[str, Any]:
    """A ``Receipt`` on the wire: only the fields this one has."""
    body: dict[str, Any] = {"id": str(receipt.id), "status": receipt.status}
    for key in ("seq", "code", "message", "result"):
        value = getattr(receipt, key)
        if value not in (None, ""):
            body[key] = value
    return body


def _conflicts(scope: str, base_versions: list[dict[str, Any]]) -> list[dict[str, Any]] | None:
    """The based-on rows' current versions when any moved, else None. Read
    under the scope's counter lock: every write to the scope takes it in
    ``record_change``, so none lands between this check and the commit."""
    if not base_versions:
        return None
    with connection.cursor() as cursor:
        cursor.execute(_HOLD_SCOPE, [scope])
    current: dict[tuple[str, str], int] = {}
    for kind in {ref["kind"] for ref in base_versions}:
        path = settings.TIDELINE["ROWS"].get(kind)
        ids = [UUID(ref["id"]) for ref in base_versions if ref["kind"] == kind]
        for row in import_string(path)(scope, ids) if path else ():
            current[(kind, str(row["id"]))] = row["version"]
    if all(current.get((ref["kind"], ref["id"])) == ref["version"] for ref in base_versions):
        return None
    return [
        {"kind": ref["kind"], "id": ref["id"], "version": current[(ref["kind"], ref["id"])]}
        for ref in base_versions
        if (ref["kind"], ref["id"]) in current
    ]


def _run(user: Any, scope: str, command: dict[str, Any], receipt: CommandReceipt) -> None:
    """Fill ``receipt`` with what running ``command`` did."""
    path = settings.TIDELINE["COMMANDS"].get(command["name"])
    if path is None:
        receipt.code = "unknown_command"
        return
    try:
        # Its own savepoint: a refusal rolls back only this command's writes.
        with transaction.atomic():
            current = _conflicts(scope, command["base_versions"])
            if current is not None:
                raise CommandError("version_conflict", "Someone changed this first.", "conflicted")
            handler: Handler = import_string(path)
            result = handler(user, scope, command["args"])
            # Fails here, not at the receipt's save, so it is internal_error.
            json.dumps(result)
    except CommandError as exc:
        receipt.status, receipt.code, receipt.message = exc.status, exc.code, exc.message
        if exc.code == "version_conflict" and current is not None:
            receipt.result = {"current": current}
        return
    except (OperationalError, InterfaceError):
        # A deadlock or a dropped connection says nothing about the command:
        # fail the push so the client resends it. Receipts before it committed.
        raise
    except Exception:
        # A bug, not the command's fault. A 500 would leave the client
        # resending it forever and nothing behind it would sync.
        logger.exception("command %s (%s) failed", command["id"], command["name"])
        receipt.code = "internal_error"
        return
    receipt.status, receipt.result = "accepted", result or None
    counter = SyncCounter.objects.filter(scope=scope).values_list("last_seq", flat=True)
    receipt.seq = counter.first() or 0


def _apply(user: Any, scope: str, command: dict[str, Any], writable: bool) -> dict[str, Any]:
    existing = CommandReceipt.objects.filter(id=command["id"]).first()
    if existing is None:
        if not writable:
            # Not stored: nothing ran, so it may run once the caller can write.
            return {"id": command["id"], "status": "rejected", "code": "permission_denied"}
        try:
            with transaction.atomic():
                receipt = CommandReceipt.objects.create(
                    id=command["id"], scope=scope, name=command["name"], status="rejected"
                )
                _run(user, scope, command, receipt)
                receipt.save()
            return receipt_json(receipt)
        except IntegrityError:
            # A concurrent replay of the same id committed first.
            existing = CommandReceipt.objects.get(id=command["id"])
    if existing.scope != scope:
        # Never reveal another scope's receipt.
        return {"id": command["id"], "status": "rejected", "code": "command_id_in_use"}
    return receipt_json(existing)


def apply_commands(
    *, user: Any, scope: str, commands: list[dict[str, Any]], writable: bool
) -> list[dict[str, Any]]:
    """Run a push's commands in order, each in its own transaction with its
    receipt, and answer one receipt each. A replayed id gets its first receipt
    back; a caller who may not write gets ``permission_denied`` and nothing runs."""
    return [_apply(user, scope, command, writable) for command in commands]
