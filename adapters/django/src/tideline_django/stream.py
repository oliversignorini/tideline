"""The live stream (docs/protocol.md, "Stream"), ported from keel's
``jobs/sse.py`` and ``jobs/pubsub.py``.

A write pokes its scope after it commits (``notify``, called by
``record_change`` and ``bump_epoch``). The poke carries nothing: each open
stream on that scope reads the scope's position from the change log and sends
it if it moved. So a dropped or doubled poke costs nothing, and the log, not
the broker, is the source of truth.

The broker is Redis pub/sub when ``settings.TIDELINE["REDIS_URL"]`` is set:
the writer and the stream may be different processes (keel runs the stream on
its own ASGI service). Unset, it is in-process and only reaches streams served
by the same process as the write.

The stream is an async generator, so it needs ASGI (uvicorn): under WSGI every
open tab would hold a sync worker for its whole life (keel's footgun 1).
"""

import asyncio
import json
import logging
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from functools import cache
from typing import Any, Protocol

from asgiref.sync import sync_to_async
from django.conf import settings
from django.db import connection, transaction
from redis import Redis
from redis import asyncio as aioredis

from tideline_django import selectors

logger = logging.getLogger(__name__)

HEARTBEAT_SECONDS = 15.0
# Waits for the next poke on any of the stream's scopes: its scope, or None on timeout.
Wait = Callable[[float], Awaitable[str | None]]


class Broker(Protocol):
    def publish(self, scope: str) -> None: ...
    def listen(self, scopes: list[str]) -> AbstractAsyncContextManager[Wait]: ...


class LocalBroker:
    """One process: a write's thread wakes the streams' event loops."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._listeners: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[str], frozenset[str]]]
        self._listeners = set()

    def publish(self, scope: str) -> None:
        with self._lock:
            listeners = list(self._listeners)
        for loop, queue, scopes in listeners:
            if scope in scopes:
                try:
                    loop.call_soon_threadsafe(queue.put_nowait, scope)
                except RuntimeError:  # its loop has closed: that stream is gone
                    pass

    @asynccontextmanager
    async def listen(self, scopes: list[str]) -> AsyncIterator[Wait]:
        queue: asyncio.Queue[str] = asyncio.Queue()
        entry = (asyncio.get_running_loop(), queue, frozenset(scopes))
        with self._lock:
            self._listeners.add(entry)

        async def wait(timeout: float) -> str | None:
            try:
                return await asyncio.wait_for(queue.get(), timeout)
            except TimeoutError:
                return None

        try:
            yield wait
        finally:
            with self._lock:
                self._listeners.discard(entry)


def _channel(scope: str) -> str:
    return f"tideline:scope:{scope}"


class RedisBroker:
    """Pub/sub is at-most-once with no buffer; that is enough here, since a
    poke only says "read the log", and the stream reads it on open."""

    def __init__(self, url: str) -> None:
        self._url = url
        # Bounded: a publish runs on the writing request's thread.
        self._client = Redis.from_url(url, socket_connect_timeout=2, socket_timeout=2)

    def publish(self, scope: str) -> None:
        self._client.publish(_channel(scope), b"")

    @asynccontextmanager
    async def listen(self, scopes: list[str]) -> AsyncIterator[Wait]:
        client = aioredis.from_url(self._url)
        pubsub = client.pubsub()
        channels = {_channel(scope): scope for scope in scopes}
        try:
            await pubsub.subscribe(*channels)
            # subscribe() only sends the command: until Redis confirms each
            # channel, a publish can miss it. Pokes before then are covered by
            # the positions the stream reads next.
            confirmed = 0
            while confirmed < len(channels):
                message = await pubsub.get_message(timeout=5)
                if message is None:
                    raise TimeoutError("Redis didn't confirm the subscription")
                confirmed += message["type"] == "subscribe"

            async def wait(timeout: float) -> str | None:
                message = await pubsub.get_message(ignore_subscribe_messages=True, timeout=timeout)
                return None if message is None else channels[message["channel"].decode()]

            yield wait
        finally:
            await pubsub.aclose()
            await client.aclose()


@cache
def _broker(url: str | None) -> Broker:
    return RedisBroker(url) if url else LocalBroker()


def broker() -> Broker:
    return _broker(settings.TIDELINE.get("REDIS_URL"))


def notify(scope: str) -> None:
    """Poke ``scope``'s streams once the current transaction commits (at once
    outside one). A failed poke is logged, never raised: the write stands,
    and clients still catch up on their next pull."""
    transaction.on_commit(lambda: broker().publish(scope), robust=True)


def _frame(event: dict[str, Any]) -> bytes:
    return f"event: seq\ndata: {json.dumps(event)}\n\n".encode()


def _positions(scopes: list[str]) -> dict[str, tuple[int, str]]:
    try:
        return {scope: selectors.position(scope) for scope in scopes}
    finally:
        # A stream lives for hours: between pokes it must not hold a DB connection.
        if not connection.in_atomic_block:
            connection.close()


async def events(scopes: list[str]) -> AsyncIterator[bytes]:
    """The SSE body: one ``seq`` event per scope on open, then one each time a
    scope's position moves, and a ``: ping`` when quiet. Ends only when the
    client goes away (the ASGI server cancels it), or when the broker fails,
    which the client counts as the stream being down."""
    # Before touching the broker: a proxy in front sees bytes at once (keel's footgun 2).
    yield b": connected\n\n"
    scopes = list(dict.fromkeys(scopes))
    async with broker().listen(scopes) as wait:
        sent: dict[str, tuple[int, str]] = {}
        moved, read_all_at = scopes, time.monotonic()
        while True:
            for scope, now in (await sync_to_async(_positions)(moved)).items():
                if sent.get(scope) != now:
                    sent[scope] = now
                    yield _frame({"scope": scope, "seq": now[0], "epoch": now[1]})
            poked = await wait(HEARTBEAT_SECONDS)
            if poked is None:
                yield b": ping\n\n"
            # Every scope is re-read once a heartbeat however busy the others are,
            # so a lost poke costs at most one heartbeat.
            if poked is None or time.monotonic() - read_all_at >= HEARTBEAT_SECONDS:
                moved, read_all_at = scopes, time.monotonic()
            else:
                moved = [poked]
