"""The demo over ASGI, which the stream needs:
``uv run uvicorn demo.asgi:application --port 4180``."""

import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "demo.settings")
application = get_asgi_application()
