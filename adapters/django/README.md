# tideline-django

Server adapter for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have, on Django. A reusable app that serves the protocol's three routes (pull, push, stream) as a Django Ninja API and keeps the change log.

```sh
pip install tideline-django   # or: uv add tideline-django
```

Needs Python 3.12+ and Django 6.1+. `pnpm dlx @tideline/cli init` writes the settings, the URL and the hooks file below for you.

**Settings.** Name your hooks by dotted path:

```python
INSTALLED_APPS = [*INSTALLED_APPS, "tideline_django"]
TIDELINE = {
    "USER": "myapp.tideline.user",  # who is calling? None answers 401
    "CAN_READ": "myapp.tideline.can_read",  # may this user sync this scope?
    "CAN_WRITE": "myapp.tideline.can_write",
    "ROWS": {"note": "myapp.tideline.note_rows"},
    "COMMANDS": {"notes.create": "myapp.tideline.create_note"},
    # When the stream runs in another process than pull and push:
    # "REDIS_URL": "redis://localhost:6379/0",
}
```

**URLs.** Then run `python manage.py migrate`:

```python
from tideline_django.api import api as tideline_api

urlpatterns += [path("tideline/", tideline_api.urls)]
```

**Record every write.** Each service that writes a synced model logs the change last in its `atomic()` block, whoever called it (a command, your REST API, the admin):

```python
from tideline_django.services import record_change

with transaction.atomic():
    note.save()
    record_change(scope=str(note.org_id), kind="note", object_id=note.id, version=note.version)
```

The live stream needs ASGI (uvicorn, daphne). The adapter never decides who may see or change a row: it asks your hooks.

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme) · [step-by-step guide](https://github.com/oliversignorini/tideline/blob/main/docs/install/keel.md) · [protocol](https://github.com/oliversignorini/tideline/blob/main/docs/protocol.md)

MIT
