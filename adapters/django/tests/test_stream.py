"""``GET {base}/stream`` outside the conformance run: what the route does where
it can't stream, and that a broken broker never fails a write."""

from uuid import uuid4

import pytest
from django.test import Client, override_settings

from demo import services as notes

pytestmark = pytest.mark.django_db


def test_under_wsgi_it_answers_503_so_the_client_polls() -> None:
    # A held-open stream would take a sync worker for its whole life.
    response = Client().get(
        "/tideline/stream", {"scope": "a"}, headers={"authorization": "Bearer ann"}
    )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "stream_unavailable"


def test_access_is_checked_before_the_transport() -> None:
    response = Client().get(
        "/tideline/stream", {"scope": "b"}, headers={"authorization": "Bearer ann"}
    )
    assert response.status_code == 403


@pytest.mark.django_db(transaction=True)
def test_a_write_commits_when_redis_is_down() -> None:
    with override_settings(TIDELINE={**_settings(), "REDIS_URL": "redis://127.0.0.1:1/0"}):
        seq = notes.create_note(scope="a", note_id=str(uuid4()), title="still saved")
    assert seq >= 1


def _settings() -> dict[str, object]:
    from django.conf import settings

    return dict(settings.TIDELINE)
