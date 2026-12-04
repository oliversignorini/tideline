# tideline behind keel's Next proxy

In a keel app the browser never calls Django directly (keel ADR-0002): one Next route handler, `apps/web/app/api/v1/[...path]/route.ts`, forwards every `/api/v1/…` call to Django, and sends the jobs stream to the separate ASGI stream service instead. tideline's three routes take the same path (D12): `pull` and `push` to Django, `stream` to the stream service.

```mermaid
flowchart LR
  B[browser] -->|/api/v1/tideline/pull, push| N[Next route handler]
  B -->|/api/v1/tideline/stream| N
  N -->|KEEL_API_INTERNAL_URL| G[Django, gunicorn]
  N -->|KEEL_API_STREAM_INTERNAL_URL| U[stream service, uvicorn]
  G -->|poke on commit| R[(Redis)]
  R --> U
```

## Django

1. Mount the API in both URLconfs, at the same path. `config/urls.py` (gunicorn) serves `pull` and `push`; under WSGI its `stream` answers 503, so a mis-routed stream degrades to polling rather than holding a worker.

   ```python
   from tideline_django.api import api as tideline_api

   urlpatterns = [
       # ...
       path("api/v1/tideline/", tideline_api.urls),
   ]
   ```

   `config/urls_stream.py` (the ASGI service, run by uvicorn) gets the same line.

2. Point the broker at keel's Redis, so a write on gunicorn reaches a stream on uvicorn. Without it, the poke never leaves the writing process.

   ```python
   TIDELINE = {
       "REDIS_URL": env("JOBS_REDIS_URL", default=CELERY_BROKER_URL),
       "CAN_READ": "...",  # the scope and permission hooks, as for pull and push
       # ...
   }
   ```

   Leave out `USER`: the default is Django's signed-in user, which is keel's `sessionid` cookie, forwarded by the proxy.

## Next

Widen the one test that picks the stream service, in `apps/web/lib/api/internal-origins.ts`:

```ts
const JOB_STREAM_PATH_PATTERN = /\/orgs\/[^/]+\/jobs\/stream\/?$/;
const TIDELINE_STREAM_PATH = /\/tideline\/stream$/;

/** True for the `/api/v1/…` paths this proxy routes to the stream service. */
export function isStreamPath(path: string): boolean {
  return JOB_STREAM_PATH_PATTERN.test(path) || TIDELINE_STREAM_PATH.test(path);
}
```

and call `isStreamPath` from the route handler where it calls `isJobStreamPath`. Nothing else changes: `proxyRequest` already pipes the upstream body through unbuffered, passes the query string (the stream's repeated `scope=`), forwards cookies, and aborts the upstream fetch when the browser goes away (`signal: request.signal`). It must also forward the client's `tideline-protocol` request header (docs/protocol.md, "Versions"): if `proxyRequest` copies only some request headers, add that one. Without it every request reads as version 1, which works today but hides a mismatch once a version 2 exists. The route handler already runs on the Node runtime with `dynamic = "force-dynamic"`, which streaming needs.

The client then opens on a same-origin base URL: `/api/v1/tideline`.

## Check it

- `curl -N -b sessionid=… "https://<app>/api/v1/tideline/stream?scope=<scope>"` prints `: connected` and an `event: seq` line at once. Nothing for seconds, then everything at once, means something in front buffers `text/event-stream`: the route sends `X-Accel-Buffering: no`, which nginx honours; other proxies need their own setting.
- A write from another tab prints a new `event: seq` line within a second. If it arrives only every 30 seconds, the client is polling: the stream answered 503 (it reached gunicorn, not uvicorn) or `REDIS_URL` is unset.
