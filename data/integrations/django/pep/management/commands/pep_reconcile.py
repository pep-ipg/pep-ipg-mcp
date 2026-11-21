# Run every 5 minutes (cron / Celery beat): python manage.py pep_reconcile
# Settles payments whose user closed the browser or whose callback failed.
from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from pep import settlement
from pep.models import PepPayment


class Command(BaseCommand):
    help = "Settle pending Pasargad IPG payments with payment-inquiry"

    def add_arguments(self, parser):
        parser.add_argument("--older-than", type=int, default=5, help="minutes since the payment was created")

    def handle(self, *args, **opts):
        cutoff = timezone.now() - timedelta(minutes=opts["older_than"])
        for p in PepPayment.objects.filter(status=PepPayment.PENDING, created_at__lt=cutoff).order_by("id")[:500]:
            self.stdout.write(f"{p.invoice}: {settlement.resolve_by_inquiry(p)}")
