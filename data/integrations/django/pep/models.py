# pep/models.py — one row per payment attempt. A retry creates a new row with a new invoice.
from django.db import models, transaction


class PepPayment(models.Model):
    PENDING, PAID, FAILED, REVERSED = "pending", "paid", "failed", "reversed"

    order_id = models.BigIntegerField(db_index=True)
    invoice = models.CharField(max_length=32, unique=True)
    amount_rial = models.PositiveBigIntegerField()
    url_id = models.CharField(max_length=128, blank=True, default="")
    status = models.CharField(max_length=16, default=PENDING, db_index=True)
    reference_number = models.CharField(max_length=32, blank=True, default="")
    track_id = models.CharField(max_length=32, blank=True, default="")
    masked_card = models.CharField(max_length=32, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def transition_from_pending(self, **fields) -> bool:
        """Atomically move out of "pending". True only for the request that won."""
        with transaction.atomic():
            won = PepPayment.objects.filter(pk=self.pk, status=self.PENDING).update(**fields) == 1
        self.refresh_from_db()
        return won
