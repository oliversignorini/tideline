"""The notes demo the conformance suite needs (docs/protocol.md, "Conformance"),
as a Django project: ``uv run python manage.py migrate``, then
``uv run uvicorn demo.asgi:application --port 4180`` (the stream needs ASGI) and
``pnpm conformance http://127.0.0.1:4180/tideline``.
"""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

# A local demo only: nothing here is a secret.
SECRET_KEY = "tideline-demo-not-a-secret"
DEBUG = True
ALLOWED_HOSTS = ["127.0.0.1", "localhost", "testserver"]

INSTALLED_APPS = ["tideline_django", "demo"]
MIDDLEWARE: list[str] = []
ROOT_URLCONF = "demo.urls"

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.environ.get("TIDELINE_DEMO_DB", BASE_DIR / "demo.sqlite3"),
        # Concurrent pushes queue for the write lock instead of failing: a
        # deferred transaction can't upgrade while another writes, and the
        # in-memory test database locks whole tables without waiting.
        "OPTIONS": {"transaction_mode": "IMMEDIATE", "timeout": 20},
        "TEST": {"NAME": BASE_DIR / "test.sqlite3"},
    }
}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
USE_TZ = True
# The live test server serves this prefix; it needs one even with no static files.
STATIC_URL = "static/"

TIDELINE = {
    # Unset: the in-process broker, one server process only (tideline_django.stream).
    "REDIS_URL": os.environ.get("TIDELINE_REDIS_URL"),
    "USER": "demo.hooks.user",
    "CAN_READ": "demo.hooks.can_read",
    "CAN_WRITE": "demo.hooks.can_write",
    "ROWS": {"note": "demo.hooks.note_rows"},
    "COMMANDS": {
        "notes.create": "demo.hooks.create_note",
        "notes.rename": "demo.hooks.rename_note",
        "notes.delete": "demo.hooks.delete_note",
    },
}
