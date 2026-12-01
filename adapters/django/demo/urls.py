from django.urls import path

from demo.push import push
from tideline_django.api import api

urlpatterns = [
    path("tideline/push", push),
    path("tideline/", api.urls),
]
