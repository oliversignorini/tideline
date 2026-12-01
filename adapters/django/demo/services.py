"""The demo's writes, as a host app's services: each in its own transaction,
``record_change`` last. Each returns the change's ``seq``."""

from django.db import transaction

from demo.models import Note
from tideline_django.services import record_change


class NotFound(Exception):
    pass


def create_note(*, scope: str, note_id: str, title: str) -> int:
    with transaction.atomic():
        note = Note.objects.create(id=note_id, scope=scope, title=title)
        return record_change(scope=scope, kind="note", object_id=note.id, version=1).seq


def rename_note(*, scope: str, note_id: str, title: str) -> int:
    with transaction.atomic():
        note = Note.objects.select_for_update().filter(scope=scope, id=note_id).first()
        if note is None:
            raise NotFound(note_id)
        note.title, note.version = title, note.version + 1
        note.save()
        return record_change(scope=scope, kind="note", object_id=note.id, version=note.version).seq


def delete_note(*, scope: str, note_id: str) -> int:
    with transaction.atomic():
        note = Note.objects.select_for_update().filter(scope=scope, id=note_id).first()
        if note is None:
            raise NotFound(note_id)
        note.delete()
        return record_change(
            scope=scope, kind="note", object_id=note_id, version=note.version + 1
        ).seq
