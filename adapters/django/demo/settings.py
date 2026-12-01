"""The notes demo the conformance suite needs (docs/protocol.md, "Conformance"),
as a Django project: ``uv run python manage.py migrate``, then
``uv run python manage.py runserver 127.0.0.1:4180`` and
``pnpm conformance http://127.0.0.1:4180/tideline``.
"""

from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

# A local demo only: nothing here is a secret.
SECRET_KEY = "tideline-demo-not-a-secret"
DEBUG = True
ALLOWED_HOSTS = ["127.0.0.1", "localhost", "testserver"]

INSTALLED_APPS = ["tideline_django", "demo"]
MIDDLEWARE: list[str] = []
ROOT_URLCONF = "demo.urls"

DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": BASE_DIR / "demo.sqlite3"}}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
USE_TZ = True
# The live test server serves this prefix; it needs one even with no static files.
STATIC_URL = "static/"

TIDELINE = {
    "USER": "demo.hooks.user",
    "CAN_READ": "demo.hooks.can_read",
    "ROWS": {"note": "demo.hooks.note_rows"},
}
