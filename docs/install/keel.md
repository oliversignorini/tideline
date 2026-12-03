# Add tideline to a keel app

A keel app (Django API, Next.js web behind its `/api/v1` proxy, Redis) gets the Django adapter in `apps/api` and the React bindings in `apps/web`. The first screen to convert is the widgets list, `/[org]/widgets`: the template's reference resource, shared by an organisation's members. Afterwards it reads from the browser's copy, deletes at once, works offline, and shows a widget created or changed anywhere (another window, the API, the edit page) within a second.

The words scope, command, applier and change log are in [the glossary](../../GLOSSARY.md); the decisions behind them in [decisions.md](../architecture/decisions.md). Why the routes split the way they do: [the keel proxy recipe](../recipes/keel-next-proxy.md). The skiff version of this guide: [skiff.md](skiff.md).

```mermaid
flowchart LR
  P["/[org]/widgets"] -->|useCollection, useCommand| C[browser copy, IndexedDB]
  C -->|/api/v1/tideline/pull, push| N[Next proxy]
  C -->|/api/v1/tideline/stream| N
  N -->|pull, push| G[Django: keel/widgets/sync.py]
  N -->|stream| U[ASGI stream service]
  G --> V[keel/widgets/services.py]
  A["REST API, edit pages"] --> V
  V -->|record_change, same transaction| DB[(Postgres)]
  V -->|poke on commit| R[(Redis)] --> U
```

A scope is one organisation, named by its id. Who may sync it and who may write to it are keel's own permission codes, asked through `has_perm` (invariant 2). Commands call the same `@audited` services as the API (invariants 3 and 7), and each service records its write in tideline's change log inside its own `transaction.atomic()`: that is what lets a write from the REST API reach a browser that synced through tideline.

## 1. Copy tideline in

tideline is not published. Its sources are copied into the app and committed there (how apps install it is still open, `decisions.md`). From a clean checkout of tideline on `beta`, after `pnpm install`:

```sh
pnpm vendor <keel>/apps/api django
pnpm vendor <keel>/apps/web/vendor/tideline protocol client react
```

The first writes `apps/api/tideline_django`, an importable Django app, migrations included: inside `apps/api` because the API's Docker build copies only that folder. The second writes `apps/web/vendor/tideline/{protocol,client,react}`: inside `apps/web` so they resolve `react` from the web app's own `node_modules`. Each folder gets a `VENDORED.md` naming the commit (with `-dirty` when the checkout had local changes: don't ship that). Commit both. To upgrade, pull tideline and run the same commands; each replaces its folders whole. Never edit the copies. `django-ninja` and `redis` are already keel dependencies.

Keep keel's checks off the copies, which tideline checks itself:

- `apps/api/pyproject.toml`: add `"tideline_django"` to ruff's `extend-exclude`, and a mypy override:

  ```toml
  # tideline's copy (`pnpm vendor`): checked in tideline, not here.
  [[tool.mypy.overrides]]
  module = ["tideline_django.*"]
  ignore_errors = true
  ```

- `apps/web/tsconfig.json`: in `compilerOptions`, `"allowImportingTsExtensions": true` and, in `paths`, `"@tideline/*": ["./vendor/tideline/*"]`; add `"vendor"` to `exclude`.
- `apps/web/vitest.config.ts`, in `resolve.alias`: `"@tideline": path.resolve(__dirname, "vendor/tideline"),`.
- `apps/web/eslint.config.mjs`: add `"vendor/**"` to the `ignores` next to `"next-env.d.ts"`.
- The root `.prettierignore`: add `apps/web/vendor/`.

## 2. Mount the adapter

In `apps/api/config/settings/base.py`, add `"tideline_django"` to `INSTALLED_APPS`, and after `JOBS_REDIS_URL`:

```python
# tideline (apps/api/tideline_django, copied in by tideline's `pnpm vendor`):
# the hooks that decide who syncs what, and the broker that carries a write
# on gunicorn to the streams on the ASGI stream service.
TIDELINE = {
    "REDIS_URL": JOBS_REDIS_URL,
    "CAN_READ": "keel.widgets.sync.can_read",
    "CAN_WRITE": "keel.widgets.sync.can_write",
    "ROWS": {"widget": "keel.widgets.sync.widget_rows"},
    "COMMANDS": {
        "widgets.create": "keel.widgets.sync.create_widget",
        "widgets.update": "keel.widgets.sync.update_widget",
        "widgets.delete": "keel.widgets.sync.delete_widget",
    },
}
```

No `USER`: the default is Django's signed-in user, from the `sessionid` cookie the proxy forwards.

Mount the API in both URLconfs at the same path, `apps/api/config/urls.py` (before `api/v1/`) and `apps/api/config/urls_stream.py`:

```python
from tideline_django.api import api as tideline_api

# ...

urlpatterns = [
    # ...
    path("api/v1/tideline/", tideline_api.urls),
]
```

Gunicorn serves `pull` and `push`; uvicorn serves `stream`. Under WSGI `stream` answers 503, so a mis-routed stream falls back to polling.

## 3. Give widgets a version, and log the ones that exist

tideline's Django adapter takes each row's version from the host. In `apps/api/keel/widgets/models.py`, on `Widget`:

```python
    # Bumped by every write in services.py; tideline's change log carries it.
    version = models.PositiveIntegerField(default=1)
```

Then `uv run python manage.py makemigrations widgets -n version` in `apps/api`.

Widgets written before tideline have no change-log entry, so no browser would ever pull them. Add one data migration after it, `apps/api/keel/widgets/migrations/0004_sync_existing_widgets.py` (its number follows your last widgets migration):

```python
"""Puts every widget written before tideline into its change log, so a
client's first pull sees it. Later writes log themselves (services.py)."""

from django.db import migrations


def backfill(apps, schema_editor):  # type: ignore[no-untyped-def]
    Widget = apps.get_model("widgets", "Widget")
    Change = apps.get_model("tideline", "Change")
    SyncCounter = apps.get_model("tideline", "SyncCounter")
    orgs = Widget.objects.values_list("organization_id", flat=True).distinct()
    for org_id in orgs:
        scope = str(org_id)
        counter, _ = SyncCounter.objects.select_for_update().get_or_create(scope=scope)
        for widget in Widget.objects.filter(organization_id=org_id).order_by("created_at", "id"):
            counter.last_seq += 1
            Change.objects.create(
                scope=scope,
                seq=counter.last_seq,
                kind="widget",
                object_id=widget.id,
                version=widget.version,
            )
        counter.save(update_fields=["last_seq"])


class Migration(migrations.Migration):
    dependencies = [
        ("widgets", "0003_version"),
        ("tideline", "0002_command_receipt"),
    ]

    operations = [migrations.RunPython(backfill, migrations.RunPython.noop)]
```

## 4. Record every write

In `apps/api/keel/widgets/services.py`, each write bumps the version under a row lock and records the change last, inside the service's one `transaction.atomic()`. `create_widget` also takes the id the browser made up (D11).

```diff
@@ from keel.billing.entitlements import check_limit
 from keel.core.audit import audited
 from keel.organizations.models import Organization
 from keel.widgets.models import Widget
+from tideline_django.services import record_change
+
+
+def _locked_version(widget: Widget) -> int:
+    """The row's version now, locked until commit, so two writers can't
+    both take the next one."""
+    return Widget.objects.select_for_update().values_list("version", flat=True).get(pk=widget.pk)
+
+
+def _record(widget: Widget, *, version: int) -> None:
+    """tideline's change log: every write to a widget, in its own
+    transaction, so every synced client sees it."""
+    record_change(
+        scope=str(widget.organization_id), kind="widget", object_id=widget.pk, version=version
+    )


 def _notify_widget_created(widget_id: Any) -> None:
@@ def create_widget(
     description: str,
     status: str,
     actor: Any,
+    id: Any = None,
 ) -> Widget:
     """The person creating the row is ``actor``, not ``created_by``:
     ``@audited`` reads the actor out of the call's ``actor`` kwarg, so a
@@ def create_widget(
     check_limit(organization, "widgets")
     with transaction.atomic():
         widget = Widget.objects.create(
+            **({"id": id} if id else {}),
             organization=organization,
             name=name,
             description=description,
             status=status,
             created_by=actor,
         )
+        _record(widget, version=widget.version)
         transaction.on_commit(lambda: _dispatch_widget_created(widget.id))
     return widget

@@ def update_widget(*, widget: Widget, actor: Any, impersonator: Any = None, **fie
     with transaction.atomic():
         for field, value in fields.items():
             setattr(widget, field, value)
-        widget.save(update_fields=list(fields))
+        widget.version = _locked_version(widget) + 1
+        widget.save(update_fields=[*fields, "version"])
+        _record(widget, version=widget.version)
     return widget


@@ def delete_widget(*, widget: Widget, actor: Any, impersonator: Any = None) -> Wi
     detached snapshot of the row that was deleted, never re-saved."""
     pk = widget.pk
     with transaction.atomic():
+        version = _locked_version(widget) + 1
         widget.delete()
-    widget.pk = pk
+        widget.pk = pk
+        _record(widget, version=version)
     return widget
```

A service that writes without `record_change` is a write no browser ever sees. `record_change` holds the organisation's counter lock until the transaction commits, so keep the transaction short.

## 5. Fill the hooks

`apps/api/keel/widgets/sync.py` answers the adapter's questions:

| Hook        | Question                          | Here                                                                                                                                    |
| ----------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `CAN_READ`  | May they sync this scope?         | `has_perm(user, org, Perm.WIDGETS_VIEW)`: members of the organisation with the view code.                                               |
| `CAN_WRITE` | May they write to it?             | `Perm.WIDGETS_MANAGE`. Asked once per push.                                                                                             |
| `ROWS`      | What do these rows look like now? | The data the browser keeps, with the row's version. An id left out is a deleted row.                                                    |
| `COMMANDS`  | What does each command do?        | Each validates its args with the API's own schemas and calls the service. A `DomainError` (a plan limit) becomes the command's refusal. |

```python
"""tideline's hooks for widgets (settings.TIDELINE): who may sync an
organisation's widgets, what a synced widget looks like, and the commands
the browser sends. A scope is one organisation, named by its id. Commands
call the same services as the API, so audit rows, limits and the change
log all behave as they do there."""

from collections.abc import Callable, Iterable
from typing import Any
from uuid import UUID

from pydantic import ValidationError

from keel.core.authz import has_perm
from keel.core.exceptions import DomainError
from keel.organizations.models import Organization
from keel.organizations.permissions import Perm
from keel.widgets import selectors, services
from keel.widgets.models import Widget
from keel.widgets.schemas import WidgetIn, WidgetPatchIn
from tideline_django.services import CommandError


def _organization(scope: str) -> Organization | None:
    try:
        return Organization.objects.filter(pk=UUID(scope)).first()
    except ValueError:
        return None


def _allowed(user: Any, scope: str, code: str) -> bool:
    organization = _organization(scope)
    return organization is not None and has_perm(user, organization, code).allowed


def can_read(user: Any, scope: str) -> bool:
    return _allowed(user, scope, Perm.WIDGETS_VIEW)


def can_write(user: Any, scope: str) -> bool:
    return _allowed(user, scope, Perm.WIDGETS_MANAGE)


def widget_rows(scope: str, ids: list[UUID]) -> Iterable[dict[str, Any]]:
    for widget in Widget.objects.filter(organization_id=scope, id__in=ids):
        yield {
            "id": widget.id,
            "version": widget.version,
            "data": {
                "name": widget.name,
                "description": widget.description,
                "status": widget.status,
                "created_at": widget.created_at.isoformat(),
            },
        }


# --- Commands ----------------------------------------------------------------


def _refused(run: Callable[[], object]) -> None:
    """A service's refusal (a limit, a validation rule) as the command's."""
    try:
        run()
    except DomainError as exc:
        raise CommandError(exc.code, exc.message) from None


def _scope_organization(scope: str) -> Organization:
    organization = _organization(scope)
    if organization is None:
        raise CommandError("not_found", "No such organisation.")
    return organization


def _parsed(schema: Any, args: dict[str, Any]) -> Any:
    try:
        return schema(**args)
    except ValidationError as exc:
        raise CommandError("invalid_args", str(exc)) from None


def _widget(scope: str, args: dict[str, Any]) -> Widget:
    try:
        widget_id = UUID(str(args.get("id")))
    except ValueError:
        raise CommandError("invalid_args", "Needs a widget id.") from None
    widget = selectors.list_widgets(_scope_organization(scope)).filter(pk=widget_id).first()
    if widget is None:
        raise CommandError("not_found", "No such widget.")
    return widget


def create_widget(user: Any, scope: str, args: dict[str, Any]) -> None:
    try:
        widget_id = UUID(str(args.get("id")))
    except ValueError:
        raise CommandError("invalid_args", "Needs a widget id.") from None
    payload = _parsed(WidgetIn, {k: v for k, v in args.items() if k != "id"})
    _refused(
        lambda: services.create_widget(
            organization=_scope_organization(scope),
            actor=user,
            id=widget_id,
            name=payload.name,
            description=payload.description,
            status=payload.status,
        )
    )


def update_widget(user: Any, scope: str, args: dict[str, Any]) -> None:
    widget = _widget(scope, args)
    fields = _parsed(WidgetPatchIn, {k: v for k, v in args.items() if k != "id"})
    _refused(
        lambda: services.update_widget(widget=widget, actor=user, **fields.dict(exclude_unset=True))
    )


def delete_widget(user: Any, scope: str, args: dict[str, Any]) -> None:
    widget = _widget(scope, args)
    _refused(lambda: services.delete_widget(widget=widget, actor=user))
```

## 6. Test it

`apps/api/keel/widgets/tests/test_sync.py`, run by `uv run pytest` in `apps/api`:

```python
"""tideline's routes for widgets (keel/widgets/sync.py): what a member
pushes comes back on pull, writes through the API sync too, and the
organisation's permissions decide who syncs and who writes."""

import json
from typing import Any
from uuid import uuid4

import pytest
from django.test import Client

from keel.accounts.models import User
from keel.organizations import services as org_services
from keel.organizations.models import Membership, Role
from keel.organizations.permissions import Perm

pytestmark = pytest.mark.django_db

BASE = "/api/v1/tideline"


def _user(label: str) -> User:
    return User.objects.create_user(
        email=f"{label}-{uuid4().hex[:8]}@example.com", password="pw-123456"
    )


def _client(user: User) -> Client:
    client = Client()
    client.force_login(user)
    return client


def _org():
    owner = _user("owner")
    org = org_services.create_organization(name="Acme", slug=f"acme-{uuid4().hex[:8]}", actor=owner)
    return org, owner


def _push(client: Client, scope: str, name: str, args: dict) -> Any:
    command = {"id": str(uuid4()), "name": name, "args": args}
    res = client.post(
        f"{BASE}/push",
        json.dumps({"scope": scope, "commands": [command]}),
        content_type="application/json",
    )
    assert res.status_code == 200, res.content
    return res.json()["results"][0]


def _pull(client: Client, scope: str) -> Any:
    res = client.get(f"{BASE}/pull", {"scope": scope})
    assert res.status_code == 200, res.content
    return res.json()


def test_a_widget_pushed_comes_back_on_pull() -> None:
    org, owner = _org()
    client, scope, widget_id = _client(owner), str(org.id), str(uuid4())
    assert (
        _push(
            client,
            scope,
            "widgets.create",
            # The browser's created_at only orders the pending row; the server keeps its own.
            {"id": widget_id, "name": "Synced", "created_at": "2000-01-01T00:00:00Z"},
        )["status"]
        == "accepted"
    )
    rows = _pull(client, scope)["rows"]
    assert [(r["id"], r["data"]["name"]) for r in rows] == [(widget_id, "Synced")]
    assert not rows[0]["data"]["created_at"].startswith("2000")

    assert (
        _push(client, scope, "widgets.update", {"id": widget_id, "name": "Renamed"})["status"]
        == "accepted"
    )
    assert _push(client, scope, "widgets.delete", {"id": widget_id})["status"] == "accepted"
    pulled = _pull(client, scope)
    assert pulled["rows"] == []
    assert [d["id"] for d in pulled["deleted"]] == [widget_id]


def test_a_widget_written_through_the_api_syncs() -> None:
    org, owner = _org()
    client = _client(owner)
    res = client.post(
        f"/api/v1/orgs/{org.slug}/widgets/",
        json.dumps({"name": "From the API"}),
        content_type="application/json",
    )
    assert res.status_code == 201, res.content
    names = [r["data"]["name"] for r in _pull(client, str(org.id))["rows"]]
    assert names == ["From the API"]


def test_permissions_decide_who_syncs_and_who_writes() -> None:
    org, _ = _org()
    scope = str(org.id)
    assert _client(_user("stranger")).get(f"{BASE}/pull", {"scope": scope}).status_code == 403

    viewer = _user("viewer")
    role = Role.objects.create(name="viewer", permissions=[Perm.WIDGETS_VIEW])
    Membership.objects.create(
        organization=org, user=viewer, role=role, status=Membership.STATUS_ACTIVE
    )
    client = _client(viewer)
    assert _pull(client, scope)["rows"] == []
    receipt = _push(client, scope, "widgets.create", {"id": str(uuid4()), "name": "Nope"})
    assert (receipt["status"], receipt["code"]) == ("rejected", "permission_denied")
```

## 7. Route the stream

In `apps/web/lib/api/internal-origins.ts`, replace `isJobStreamPath` with one that also picks tideline's stream:

```ts

const JOB_STREAM_PATH_PATTERN = /\/orgs\/[^/]+\/jobs\/stream\/?$/;
const TIDELINE_STREAM_PATH = /\/tideline\/stream$/;

/** True for the `/api/v1/…` paths this proxy routes to the stream
 * service instead of the regular API origin: the jobs stream and
 * tideline's. */
export function isStreamPath(path: string): boolean {
  return JOB_STREAM_PATH_PATTERN.test(path) || TIDELINE_STREAM_PATH.test(path);
}
```

and call `isStreamPath` where `apps/web/app/api/v1/[...path]/route.ts` called `isJobStreamPath`. Nothing else in the proxy changes: it already streams the body through, passes the query string, forwards cookies and aborts upstream when the browser goes away.

## 8. Convert the widgets list

New: `apps/web/lib/widgets/sync.tsx`, the browser's half of the contract. Its row shape matches `widget_rows` in `sync.py`; each applier shows a command's result before the server answers; `WidgetsSync` opens one copy per user and organisation:

```tsx
"use client";

import { collection, openClient, type ApplierTx, type Client } from "@tideline/client";
import { createTideline } from "@tideline/react";
import { useEffect, useState, type ReactNode } from "react";

/** A widget as the browser holds it: apps/api/keel/widgets/sync.py's
 * `widget_rows` sends this shape. */
export interface SyncedWidget {
  name: string;
  description: string;
  status: string;
  created_at: string;
}

const collections = { widget: collection<SyncedWidget>() };
type Tx = ApplierTx<typeof collections>;

/** Each command's instant local result; the server's answer replaces it. */
const appliers = {
  "widgets.create": (
    tx: Tx,
    args: {
      id: string;
      name: string;
      description?: string;
      status?: string;
      created_at: string;
    },
  ) =>
    tx.put("widget", args.id, {
      name: args.name,
      description: args.description ?? "",
      status: args.status ?? "",
      created_at: args.created_at,
    }),
  "widgets.update": (tx: Tx, { id, ...patch }: { id: string } & Partial<SyncedWidget>) => {
    const widget = tx.get("widget", id);
    if (!widget) throw new Error("No such widget.");
    tx.put("widget", id, { ...widget.data, ...patch });
  },
  "widgets.delete": (tx: Tx, args: { id: string }) => tx.delete("widget", args.id),
};

/** Bump it when SyncedWidget changes shape: every browser drops its copy
 * and pulls again. */
const SCHEMA_HASH = "1";

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

/** Opens this user's local copy of an organisation's widgets and keeps it
 * synced through the /api/v1 proxy (cookie auth, like every other call). */
export function WidgetsSync({
  userId,
  orgId,
  fallback,
  children,
}: {
  userId: string;
  orgId: string;
  fallback: ReactNode;
  children: ReactNode;
}) {
  const [client, setClient] = useState<Client>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    let opened: Client | undefined;
    let gone = false;
    void openClient({
      // One local database per user and organisation: a shared browser
      // never shows one user what another may see.
      name: `widgets-${userId}-${orgId}`,
      schemaHash: SCHEMA_HASH,
      url: "/api/v1/tideline",
      scopes: [orgId],
      collections,
      appliers,
    }).then(
      (c) => {
        if (gone) c.close();
        else setClient((opened = c));
      },
      // No IndexedDB (a private window in some browsers), or no Web Locks
      // (a page that isn't a secure context: https, or localhost).
      (error: unknown) => setFailed(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      gone = true;
      opened?.close();
    };
  }, [userId, orgId]);

  if (failed)
    return (
      <p role="alert" className="text-sm text-destructive">
        The offline copy did not open: {failed}
      </p>
    );
  if (!client) return fallback;
  return <Provider client={client}>{children}</Provider>;
}
```

`apps/web/app/(app)/app/[org]/widgets/page.tsx` reads the copy instead of paging through `listWidgets`, and deletes with a command instead of `deleteWidget`:

```diff
@@
 import { Can } from "@/components/org/can";
 import { useOrgContext } from "@/lib/org/org-context";
 import { Perm } from "@/lib/org/permissions";
-import { deleteWidget, listWidgets } from "@/lib/widgets/api";
-import type { WidgetOut } from "@keel/api-client";
+import {
+  type SyncedWidget,
+  useCollection,
+  useCommand,
+  useSyncStatus,
+  WidgetsSync,
+} from "@/lib/widgets/sync";
 import {
   AlertDialog,
   AlertDialogAction,
@@ import {
 } from "@keel/ui";
 import { Box, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
 import Link from "next/link";
-import { useCallback, useEffect, useMemo, useState } from "react";
+import { useMemo, useState } from "react";
 import { toast } from "sonner";

 import { statusLabel } from "./_components/widget-status-field";
 import { WidgetsTableSkeleton } from "./_components/widgets-table-skeleton";

-function cursorFromUrl(url: string | null | undefined): string | undefined {
-  if (!url) return undefined;
-  return new URL(url).searchParams.get("cursor") ?? undefined;
-}
+/** A synced widget as a table row. */
+type WidgetRow = SyncedWidget & { id: string };

-/** `/[org]/widgets` — generated by `pnpm gen resource Widget --ui`.
- * The canonical `<DataTable>` usage: cursor
- * pagination (never offset — the API's `next`/`previous` are opaque URLs),
- * row selection with a permission-gated bulk action, and an empty state
- * with a primary action. */
+/** `/[org]/widgets` — reads the organisation's widgets from the browser's
+ * synced copy (tideline, lib/widgets/sync.tsx): it shows at once, works
+ * offline, and a change from another window or the API arrives live. The
+ * whole organisation syncs, so the table has no pages. Row selection with a
+ * permission-gated bulk action, and an empty state with a primary action. */
 export default function WidgetsPage() {
+  const { me, currentOrg } = useOrgContext();
+  if (!me || !currentOrg) return null;
+  return (
+    <WidgetsSync
+      userId={me.user.id}
+      orgId={currentOrg.id}
+      fallback={
+        <div>
+          <PageHeader title="Widgets" />
+          <WidgetsTableSkeleton />
+        </div>
+      }
+    >
+      <WidgetsList />
+    </WidgetsSync>
+  );
+}
+
+function WidgetsList() {
   const { currentOrg } = useOrgContext();
-  const [widgets, setWidgets] = useState<WidgetOut[]>([]);
-  const [cursor, setCursor] = useState<string | undefined>(undefined);
-  const [history, setHistory] = useState<(string | undefined)[]>([]);
-  const [next, setNext] = useState<string | null>(null);
-  const [loading, setLoading] = useState(true);
-  const [rowPendingDelete, setRowPendingDelete] = useState<WidgetOut | null>(null);
+  const synced = useCollection("widget");
+  const status = useSyncStatus();
+  const remove = useCommand("widgets.delete");
+  const widgets = useMemo<WidgetRow[]>(
+    () =>
+      [...synced]
+        .map((row) => ({ id: row.id, ...row.data }))
+        .sort((a, b) => b.created_at.localeCompare(a.created_at)),
+    [synced],
+  );
+  const [rowPendingDelete, setRowPendingDelete] = useState<WidgetRow | null>(null);
   const [bulkPendingDelete, setBulkPendingDelete] = useState<{
     ids: string[];
     clearSelection: () => void;
   } | null>(null);

-  const load = useCallback(
-    async (targetCursor: string | undefined) => {
-      if (!currentOrg) return;
-      setLoading(true);
-      const page = await listWidgets(currentOrg.slug, { cursor: targetCursor });
-      setWidgets(page.results);
-      setNext(page.next ?? null);
-      setLoading(false);
-    },
-    [currentOrg],
-  );
-
-  useEffect(() => {
-    void load(cursor);
-  }, [currentOrg, cursor, load]);
-
   const canManage = currentOrg?.permissions.includes(Perm.WIDGETS_MANAGE) ?? false;
   const createPerm = Perm.WIDGETS_MANAGE;

-  const columns = useMemo<ColumnDef<WidgetOut>[]>(
+  const columns = useMemo<ColumnDef<WidgetRow>[]>(
     () => [
       {
         accessorKey: "name",
@@ export default function WidgetsPage() {
               id: "actions",
               header: "",
               enableHiding: false,
-              cell: ({ row }: { row: { original: WidgetOut } }) => (
+              cell: ({ row }: { row: { original: WidgetRow } }) => (
                 <DropdownMenu>
                   <DropdownMenuTrigger asChild>
                     <Button variant="ghost" size="icon-sm">
@@ export default function WidgetsPage() {
                   </DropdownMenuContent>
                 </DropdownMenu>
               ),
-            } satisfies ColumnDef<WidgetOut>,
+            } satisfies ColumnDef<WidgetRow>,
           ]
         : []),
     ],
@@ export default function WidgetsPage() {

   if (!currentOrg) return null;

+  // Gone from the table at once; the server's answer follows in the
+  // background. A rejection means the delete was never queued: say so.
+  const deleteAll = (ids: string[]) =>
+    Promise.all(ids.map((id) => remove(currentOrg!.id, { id }))).then(
+      () => true,
+      (e: unknown) => {
+        toast.error(e instanceof Error ? e.message : String(e));
+        return false;
+      },
+    );
+
   async function onConfirmRowDelete() {
     if (!rowPendingDelete) return;
     const row = rowPendingDelete;
-    await deleteWidget(currentOrg!.slug, row.id);
     setRowPendingDelete(null);
+    if (!(await deleteAll([row.id]))) return;
     toast.success(`${row.name} deleted`);
-    await load(cursor);
   }

   async function onConfirmBulkDelete() {
     if (!bulkPendingDelete) return;
     const { ids, clearSelection } = bulkPendingDelete;
-    await Promise.all(ids.map((id) => deleteWidget(currentOrg!.slug, id)));
     setBulkPendingDelete(null);
     clearSelection();
+    if (!(await deleteAll(ids))) return;
     toast.success(`${ids.length} widget${ids.length === 1 ? "" : "s"} deleted`);
-    await load(cursor);
   }

-  const isEmpty = !loading && widgets.length === 0;
+  const isEmpty = widgets.length === 0;

   const createButton = (
     <Can code={createPerm}>
@@ export default function WidgetsPage() {
     <div>
       <PageHeader
         title="Widgets"
-        description="Generated by `pnpm gen resource Widget --ui`."
+        description={
+          status.pending
+            ? `${status.pending} change${status.pending === 1 ? "" : "s"} waiting to sync${status.online ? "" : " (offline)"}`
+            : "Generated by `pnpm gen resource Widget --ui`."
+        }
         actions={isEmpty ? undefined : createButton}
       />
-      {loading && widgets.length === 0 ? (
-        <WidgetsTableSkeleton />
-      ) : (
-        <DataTable
-          columns={columns}
-          data={widgets}
-          isLoading={loading}
-          emptyState={
-            <EmptyState
-              icon={<Box />}
-              title="No widgets yet"
-              description="Create one to see the full CRUD slice."
-              action={createButton}
-            />
-          }
-          hasNextPage={Boolean(next)}
-          hasPreviousPage={history.length > 0}
-          onNextPage={() => {
-            setHistory((entries) => [...entries, cursor]);
-            setCursor(cursorFromUrl(next));
-          }}
-          onPreviousPage={() => {
-            setHistory((entries) => {
-              const nextHistory = entries.slice(0, -1);
-              setCursor(entries.at(-1));
-              return nextHistory;
-            });
-          }}
-          bulkActions={
-            canManage
-              ? (ids, clearSelection) => (
-                  <Button
-                    variant="destructive"
-                    size="sm"
-                    onClick={() => setBulkPendingDelete({ ids, clearSelection })}
-                  >
-                    <Trash2 />
-                    Delete
-                  </Button>
-                )
-              : undefined
-          }
-        />
-      )}
+      <DataTable
+        columns={columns}
+        data={widgets}
+        emptyState={
+          <EmptyState
+            icon={<Box />}
+            title="No widgets yet"
+            description="Create one to see the full CRUD slice."
+            action={createButton}
+          />
+        }
+        hasNextPage={false}
+        hasPreviousPage={false}
+        onNextPage={() => {}}
+        onPreviousPage={() => {}}
+        bulkActions={
+          canManage
+            ? (ids, clearSelection) => (
+                <Button
+                  variant="destructive"
+                  size="sm"
+                  onClick={() => setBulkPendingDelete({ ids, clearSelection })}
+                >
+                  <Trash2 />
+                  Delete
+                </Button>
+              )
+            : undefined
+        }
+      />

       <AlertDialog
         open={Boolean(rowPendingDelete)}
```

The new and edit pages stay on the REST API: their writes go through the same services, so they reach the list live. The list no longer pages: a scope syncs whole (D16).

The browser's copy needs IndexedDB and Web Locks, so the page must be a secure context: `https`, or `localhost`. keel's dev hosts are `http://app.lvh.me`, which is not one: in Chrome, add `http://app.lvh.me:3000` (your slot's web port) at `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and relaunch. Without it the page says the offline copy did not open. Production serves `https` and needs nothing.

## 9. Check it

- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` pass, and in `apps/api`: `uv run lint-imports`, `uv run python ../../scripts/check_permission_lint.py`, `uv run python manage.py makemigrations --check --dry-run`.
- `pnpm env:up`, then in `apps/api` `uv run python manage.py migrate` and `uv run python manage.py seed_demo`, then `pnpm dev:slot`. Sign in as `owner@demo.keel.test` (password `demo-password-123`) and open `/demo-org/widgets` in two windows: the three seeded widgets are there. Create a widget in one window: it shows in the other within a second. Delete it from the other: it leaves the first.
- With the network off (DevTools, Offline), delete a widget: it goes at once and the header says a change is waiting. Back online, it leaves the other window.

## The next resource

Each further resource repeats steps 3 to 6 and 8: a `version` field and its backfill, `record_change` in its services, its `ROWS` entry and commands in a `sync.py`, and a collection with its appliers in the browser. Bump `SCHEMA_HASH` whenever a synced row's shape changes. A resource scoped by organisation shares the widgets' scope; one browser copy can hold several collections, so move `WidgetsSync` up to the organisation layout once a second screen syncs.
