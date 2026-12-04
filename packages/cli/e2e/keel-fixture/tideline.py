"""config/tideline.py as ``tideline init`` wrote it into keel, with the three
hooks filled and keel's widgets as the synced kind (e2e/keel.test.ts copies
it in, and points settings' ROWS and COMMANDS at the widget hooks)."""

from collections.abc import Iterable
from typing import Any
from uuid import UUID

from django.http import HttpRequest
from keel.core.authz import has_perm
from keel.organizations.models import Organization
from keel.organizations.permissions import Perm
from keel.widgets.models import Widget
from tideline_django.services import CommandError, record_change


def user(request: HttpRequest) -> Any | None:
    return request.user if request.user.is_authenticated else None


def _allowed(user: Any, scope: str, code: str) -> bool:
    try:
        organization = Organization.objects.filter(pk=UUID(scope)).first()
    except ValueError:
        return False
    return organization is not None and has_perm(user, organization, code).allowed


def can_read(user: Any, scope: str) -> bool:
    return _allowed(user, scope, Perm.WIDGETS_VIEW)


def can_write(user: Any, scope: str) -> bool:
    return _allowed(user, scope, Perm.WIDGETS_MANAGE)


# shortcut: widgets here are only created and deleted, so a live one is at version 1;
# an app that edits them keeps a version on the model (docs/install/keel.md, step 3).
def widget_rows(scope: str, ids: list[UUID]) -> Iterable[dict[str, Any]]:
    for widget in Widget.objects.filter(organization_id=scope, id__in=ids):
        yield {"id": widget.id, "version": 1, "data": {"name": widget.name}}


def create_widget(user: Any, scope: str, args: dict[str, Any]) -> None:
    widget = Widget.objects.create(
        id=UUID(str(args["id"])), organization_id=scope, name=args["name"], created_by=user
    )
    record_change(scope=scope, kind="widget", object_id=widget.id, version=1)


def delete_widget(user: Any, scope: str, args: dict[str, Any]) -> None:
    deleted, _ = Widget.objects.filter(organization_id=scope, id=args["id"]).delete()
    if not deleted:
        raise CommandError("not_found", "No such widget.")
    record_change(scope=scope, kind="widget", object_id=args["id"], version=2)
