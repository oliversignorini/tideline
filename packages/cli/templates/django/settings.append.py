# tideline (`tideline init`): its app, and the hooks in __HOOKS_FILE__.
INSTALLED_APPS = [*INSTALLED_APPS, "tideline_django"]
TIDELINE = {
    "USER": "__HOOKS_MODULE__.user",
    "CAN_READ": "__HOOKS_MODULE__.can_read",
    "CAN_WRITE": "__HOOKS_MODULE__.can_write",
    "ROWS": {"item": "__HOOKS_MODULE__.item_rows"},
    "COMMANDS": {"items.create": "__HOOKS_MODULE__.create_item"},
    # When the stream runs in another process than pull and push (an ASGI
    # service beside gunicorn), they meet through Redis:
    # "REDIS_URL": "redis://localhost:6379/0",
}
