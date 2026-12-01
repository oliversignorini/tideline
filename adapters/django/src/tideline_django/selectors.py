"""Reads for pull: the current state of every row changed since ``since``
(docs/protocol.md, "Pull"), ported from sireline's ``changes_since``."""

from collections.abc import Callable, Iterable
from typing import Any
from uuid import UUID

from django.conf import settings
from django.utils.module_loading import import_string

from tideline_django.models import Change

DEFAULT_LIMIT = 500
MAX_LIMIT = 2000

# A host hook: the live rows of one kind among ``ids``, each as
# ``{"id", "version", "data"}``. An id it leaves out was deleted.
RowsHook = Callable[[str, list[UUID]], Iterable[dict[str, Any]]]


def _rows_hook(kind: str) -> RowsHook:
    hook: RowsHook = import_string(settings.TIDELINE["ROWS"][kind])
    return hook


def changes_since(
    scope: str, since: int = 0, limit: int = DEFAULT_LIMIT, epoch: str | None = None
) -> dict[str, Any]:
    """One page of ``scope``'s change log after ``since``, at most ``limit``
    entries, as a ``PullResponse``. A row changed several times appears once;
    a row that no longer exists is a tombstone in ``deleted``.

    The client's copy is from before the scope's data was replaced when its
    ``epoch`` is missing or not the current one (a reseed), or its ``since`` is
    past the scope's last change (a restore). It reads from 0 again, with
    ``reset`` so it drops its old copy first."""
    log = Change.objects.filter(scope=scope)
    # The log's first entry is new whenever the data is replaced. An empty
    # scope still needs an epoch; "0" is no entry's id.
    first = log.order_by("seq").values_list("id", flat=True).first()
    current_epoch = str(first or 0)
    reset = since > 0 and (epoch != current_epoch or not log.filter(seq__gte=since).exists())
    if reset:
        since = 0
    limit = min(limit, MAX_LIMIT)
    entries = list(
        log.filter(seq__gt=since)
        .order_by("seq")
        .values_list("seq", "kind", "object_id", "version")[: limit + 1]
    )
    has_more = len(entries) > limit
    entries = entries[:limit]
    # The last version each row reached in this page, in first-change order.
    named: dict[str, dict[UUID, int]] = {}
    for _, kind, object_id, version in entries:
        named.setdefault(kind, {})[object_id] = version
    rows: list[dict[str, Any]] = []
    deleted: list[dict[str, Any]] = []
    for kind, versions in named.items():
        live = {UUID(str(r["id"])): r for r in _rows_hook(kind)(scope, list(versions))}
        for object_id, version in versions.items():
            row = live.get(object_id)
            ref = {"kind": kind, "id": str(object_id)}
            if row is None:
                deleted.append({**ref, "version": version})
            else:
                rows.append({**ref, "version": row["version"], "data": row["data"]})
    return {
        "scope": scope,
        "seq": entries[-1][0] if entries else since,
        "epoch": current_epoch,
        "has_more": has_more,
        "reset": reset,
        "rows": rows,
        "deleted": deleted,
    }
