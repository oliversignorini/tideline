# tideline (`tideline init`): pull, push and stream.
from django.urls import path  # noqa: E402
from tideline_django.api import api as tideline_api  # noqa: E402

urlpatterns += [path("__URL_PREFIX__", tideline_api.urls)]
