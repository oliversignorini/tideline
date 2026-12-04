from django.urls import path

from tideline_django.api import api

urlpatterns = [
    path("tideline/", api.urls),
]
