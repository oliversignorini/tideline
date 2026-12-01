"""The per-scope change log behind pull (D7, D8), ported from sireline's sync app.

Every write to a synced row appends a ``Change`` numbered from its scope's
``SyncCounter``. Taking the number locks the counter row until the writing
transaction commits, so numbers are handed out in commit order and a client
at ``seq`` N has seen every change up to N. Data shape only.
"""

from django.db import models


class SyncCounter(models.Model):
    scope = models.CharField(max_length=128, primary_key=True)
    last_seq = models.BigIntegerField(default=0)
    # Part of the epoch: bump_epoch moves it when who may see what changes (D9).
    epoch_bumps = models.PositiveIntegerField(default=0)

    def __str__(self) -> str:
        return f"{self.scope}@{self.last_seq}"


class Change(models.Model):
    # Never reused, so the first entry's id names the scope's epoch (selectors).
    id = models.BigAutoField(primary_key=True)
    scope = models.CharField(max_length=128)
    seq = models.BigIntegerField()
    kind = models.CharField(max_length=64)
    object_id = models.UUIDField()
    # The row's version once this change committed: a tombstone's only source.
    version = models.PositiveIntegerField()

    class Meta:
        constraints = (
            models.UniqueConstraint(fields=("scope", "seq"), name="tideline_seq_unique_per_scope"),
        )

    def __str__(self) -> str:
        return f"{self.scope} {self.seq} {self.kind} {self.object_id}@{self.version}"


class CommandReceipt(models.Model):
    """The answer to one pushed command (D6, D11), ported from sireline's commands
    app. Keyed by the client's command id, so a replay finds it and gets the
    same answer instead of running twice. Stored in the command's own
    transaction: it is part of the scope's data, and a restore takes it back too."""

    id = models.UUIDField(primary_key=True)
    scope = models.CharField(max_length=128)
    name = models.CharField(max_length=64)
    status = models.CharField(max_length=16)
    code = models.CharField(max_length=64, blank=True, default="")
    message = models.TextField(blank=True, default="")
    result = models.JSONField(null=True, blank=True)
    seq = models.BigIntegerField(null=True, blank=True)

    def __str__(self) -> str:
        return f"{self.name} {self.status}"
