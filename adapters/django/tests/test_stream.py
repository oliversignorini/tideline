"""``GET {base}/stream`` outside the conformance run: what the route does where
it can't stream, that a broken broker never fails a write, and the stream's own
logic (``events``, the brokers), ported from keel's ``test_sse.py`` and
``test_pubsub.py``."""

import asyncio
import os
import threading
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
from django.conf import settings
from django.db import connection
from django.test import Client, override_settings
from redis import Redis
from redis.exceptions import RedisError

from demo import services as notes
from tideline_django import stream

pytestmark = pytest.mark.django_db

REDIS_URL = os.environ.get("TIDELINE_TEST_REDIS_URL", "redis://127.0.0.1:6379/15")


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
    with override_settings(TIDELINE={**settings.TIDELINE, "REDIS_URL": "redis://127.0.0.1:1/0"}):
        seq = notes.create_note(scope="a", note_id=str(uuid4()), title="still saved")
    assert seq >= 1


class FakeBroker:
    """Pokes come from ``pokes``; ``wait`` times out like a real broker's."""

    def __init__(self) -> None:
        self.pokes: asyncio.Queue[str] = asyncio.Queue()

    @asynccontextmanager
    async def listen(self, scopes: list[str]) -> AsyncIterator[stream.Wait]:
        async def wait(timeout: float) -> str | None:
            try:
                return await asyncio.wait_for(self.pokes.get(), timeout)
            except TimeoutError:
                return None

        yield wait


@pytest.fixture
def positions(monkeypatch: pytest.MonkeyPatch) -> dict[str, tuple[int, str]]:
    """The change log as the stream reads it; a test moves a scope by editing it."""
    now = {"a": (0, "e"), "b": (0, "e")}
    monkeypatch.setattr(stream, "_positions", lambda scopes: {s: now[s] for s in scopes})
    return now


def _seq(scope: str, seq: int) -> bytes:
    return stream._frame({"scope": scope, "seq": seq, "epoch": "e"})


def test_the_first_byte_comes_before_the_broker_is_touched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A proxy buffering text/event-stream shows up as a slow first byte.
    def untouchable() -> stream.Broker:
        raise AssertionError("touched the broker before the first byte")

    monkeypatch.setattr(stream, "broker", untouchable)

    async def run() -> bytes:
        events = stream.events(["a"])
        first = await events.__anext__()
        await events.aclose()
        return first

    started = time.perf_counter()
    assert asyncio.run(run()) == b": connected\n\n"
    assert time.perf_counter() - started < 1.0


def test_a_poke_that_moved_nothing_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, positions: dict[str, tuple[int, str]]
) -> None:
    fake = FakeBroker()
    monkeypatch.setattr(stream, "broker", lambda: fake)

    async def run() -> list[bytes]:
        events = stream.events(["a", "b", "a"])
        got = [await events.__anext__() for _ in range(3)]
        fake.pokes.put_nowait("a")  # a doubled poke: a hasn't moved
        positions["b"] = (1, "e")
        fake.pokes.put_nowait("b")
        got.append(await asyncio.wait_for(events.__anext__(), 1))
        await events.aclose()
        return got

    assert asyncio.run(run()) == [b": connected\n\n", _seq("a", 0), _seq("b", 0), _seq("b", 1)]


def test_a_quiet_spell_pings_and_re_reads_every_scope(
    monkeypatch: pytest.MonkeyPatch, positions: dict[str, tuple[int, str]]
) -> None:
    monkeypatch.setattr(stream, "HEARTBEAT_SECONDS", 0.05)
    monkeypatch.setattr(stream, "broker", FakeBroker)

    async def run() -> list[bytes]:
        events = stream.events(["a", "b"])
        [await events.__anext__() for _ in range(3)]
        positions["b"] = (2, "e")  # its poke was lost
        got = [await asyncio.wait_for(events.__anext__(), 1) for _ in range(2)]
        await events.aclose()
        return got

    assert asyncio.run(run()) == [b": ping\n\n", _seq("b", 2)]


def test_a_lost_poke_is_caught_up_while_another_scope_is_busy(
    monkeypatch: pytest.MonkeyPatch, positions: dict[str, tuple[int, str]]
) -> None:
    # Pokes on a never let wait() time out; b must still be re-read once a heartbeat.
    monkeypatch.setattr(stream, "HEARTBEAT_SECONDS", 0.2)
    fake = FakeBroker()
    monkeypatch.setattr(stream, "broker", lambda: fake)

    async def run() -> bytes:
        async def busy() -> None:
            while True:
                fake.pokes.put_nowait("a")
                await asyncio.sleep(0.01)

        poker = asyncio.create_task(busy())
        events = stream.events(["a", "b"])
        [await events.__anext__() for _ in range(3)]
        positions["b"] = (1, "e")  # its poke was lost
        try:
            return await asyncio.wait_for(events.__anext__(), 2)
        finally:
            poker.cancel()
            await events.aclose()

    assert asyncio.run(run()) == _seq("b", 1)


@pytest.mark.django_db(transaction=True)
def test_reading_positions_leaves_no_connection_open() -> None:
    # Else each open stream holds a DB connection for its whole life.
    result: list[object] = []

    def read() -> None:
        result.append(stream._positions(["a"])["a"][0])
        result.append(connection.connection)

    thread = threading.Thread(target=read)
    thread.start()
    thread.join()
    assert result == [0, None]


def test_the_local_broker_pokes_each_listener_on_that_scope_from_any_thread() -> None:
    async def run() -> tuple[str | None, ...]:
        broker = stream.LocalBroker()
        async with (
            broker.listen(["a"]) as first,
            broker.listen(["a", "b"]) as second,
            broker.listen(["b"]) as other,
        ):
            writer = threading.Thread(target=broker.publish, args=("a",))
            writer.start()
            writer.join()
            return await first(1), await second(1), await other(0.05)

    assert asyncio.run(run()) == ("a", "a", None)


def _redis_up() -> bool:
    try:
        return bool(Redis.from_url(REDIS_URL, socket_connect_timeout=1).ping())
    except RedisError:
        return False


@pytest.mark.skipif(not _redis_up(), reason=f"no Redis at {REDIS_URL}")
def test_the_redis_broker_hears_a_poke_sent_as_soon_as_listen_returns() -> None:
    # listen() waits for Redis to confirm the subscription, so this poke can't be lost.
    scope = str(uuid4())

    async def run() -> tuple[str | None, str | None]:
        broker = stream.RedisBroker(REDIS_URL)
        async with broker.listen([scope, str(uuid4())]) as wait:
            broker.publish(scope)
            return await wait(1), await wait(0.05)

    assert asyncio.run(run()) == (scope, None)


def test_channel_naming_is_stable_per_scope() -> None:
    assert stream._channel("abc") == "tideline:scope:abc"
