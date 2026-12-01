from django.db import models


class Note(models.Model):
    # Client-generated UUIDv7 (D11).
    id = models.UUIDField(primary_key=True)
    scope = models.CharField(max_length=128)
    title = models.TextField()
    version = models.PositiveIntegerField(default=1)

    def __str__(self) -> str:
        return f"{self.title}@{self.version}"
