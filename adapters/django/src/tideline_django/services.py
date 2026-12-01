"""Writes to the change log. Called by every host service that changes a
synced row, inside that service's own transaction."""

from uuid import UUID

from django.db import connection, transaction

from tideline_django.models import Change, SyncCounter

_COUNTER = SyncCounter._meta.db_table
# One statement takes the next number and locks the scope's counter row until
# the caller commits. Postgres and SQLite (3.35+) both run it.
_NEXT_SEQ = (
    f"INSERT INTO {_COUNTER} (scope, last_seq, epoch_bumps) VALUES (%s, 1, 0) "
    f"ON CONFLICT (scope) DO UPDATE SET last_seq = {_COUNTER}.last_seq + 1 "
    "RETURNING last_seq"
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
