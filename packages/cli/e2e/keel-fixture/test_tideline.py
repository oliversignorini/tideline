"""keel/widgets/tests/test_tideline.py in e2e/keel.test.ts's scratch copy:
widgets sync through the mount ``tideline init`` added, and keel's own
permissions decide who syncs."""

import json
import os
from typing import Any
from uuid import uuid4

import pytest
from django.test import Client
from keel.accounts.models import User
from keel.organizations import services as org_services

pytestmark = pytest.mark.django_db

# The URL `tideline init` gave the browser half (apps/web/lib/tideline/client.tsx).
BASE = os.environ["TIDELINE_URL"]


def _user(label: str) -> User:
    return User.objects.create_user(email=f"{label}-{uuid4().hex[:8]}@example.com", password="pw")


def _client(user: User | None) -> Client:
    client = Client()
    if user:
        client.force_login(user)
    return client


def _push(client: Client, scope: str, name: str, args: dict[str, Any]) -> Any:
    command = {"id": str(uuid4()), "name": name, "args": args}
    body = json.dumps({"scope": scope, "commands": [command]})
    res = client.post(f"{BASE}/push", body, content_type="application/json")
    assert res.status_code == 200, res.content
    return res.json()["results"][0]


def test_a_widget_pushed_comes_back_on_pull_and_its_delete_as_a_tombstone() -> None:
    owner = _user("owner")
    org = org_services.create_organization(name="Acme", slug=f"acme-{uuid4().hex[:8]}", actor=owner)
    client, scope, widget_id = _client(owner), str(org.id), str(uuid4())

    created = _push(client, scope, "widgets.create", {"id": widget_id, "name": "Synced"})
    assert created["status"] == "accepted"
    rows = client.get(f"{BASE}/pull", {"scope": scope}).json()["rows"]
    assert [(r["id"], r["data"]["name"]) for r in rows] == [(widget_id, "Synced")]

    assert _push(client, scope, "widgets.delete", {"id": widget_id})["status"] == "accepted"
    pulled = client.get(f"{BASE}/pull", {"scope": scope}).json()
    assert pulled["rows"] == []
    assert [d["id"] for d in pulled["deleted"]] == [widget_id]


def test_keel_permissions_decide_who_syncs() -> None:
    owner = _user("owner")
    org = org_services.create_organization(name="Acme", slug=f"acme-{uuid4().hex[:8]}", actor=owner)
    assert _client(None).get(f"{BASE}/pull", {"scope": str(org.id)}).status_code == 401
    assert _client(_user("stranger")).get(f"{BASE}/pull", {"scope": str(org.id)}).status_code == 403
