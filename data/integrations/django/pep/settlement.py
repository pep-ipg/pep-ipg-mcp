# pep/settlement.py — decides what happens to a pending payment.
# Used by the callback view and by `python manage.py pep_reconcile`. Safe to run repeatedly.
import logging

from . import client
from .models import PepPayment

log = logging.getLogger("pep")

SETTLED_OK = {13029, 13428}               # already confirmed / already verified → success
FINAL_FAIL = {13016, 13025, 13030, 13033}


def fulfill(p: PepPayment) -> None:
    """Your business logic: mark the order paid, send the receipt, ... Raise to trigger a reverse."""
    from django.apps import apps

    Order = apps.get_model("shop", "Order")  # change to your app/model
    Order.objects.filter(pk=p.order_id).update(status="paid")


def settle(p: PepPayment) -> str:
    """Verify on the server. Never trust status=success from the query string."""
    if p.status != PepPayment.PENDING or not p.url_id:
        return p.status
    v = client.verify_payment(p.invoice, p.url_id)
    code = v["resultCode"]

    if code == 0 and v.get("data"):
        data = v["data"]
        if int(data.get("amount", -1)) != p.amount_rial:
            log.error("amount mismatch, reversing %s paid=%s", p.invoice, data.get("amount"))
            client.reverse(p.invoice, p.url_id)
            p.transition_from_pending(status=PepPayment.REVERSED)
            return PepPayment.REVERSED
        return _mark_paid_and_deliver(p, reference_number=str(data.get("referenceNumber", "")),
                                      track_id=str(data.get("trackId", "")),
                                      masked_card=str(data.get("maskedCardNumber", "")))
    if code in SETTLED_OK:
        return _mark_paid_and_deliver(p)
    if code in FINAL_FAIL:
        p.transition_from_pending(status=PepPayment.FAILED)
        return PepPayment.FAILED
    if code == 13075:                       # verify window passed
        return resolve_by_inquiry(p, may_verify=False)
    log.warning("verify not decided, will retry %s code=%s", p.invoice, code)
    return PepPayment.PENDING


def resolve_by_inquiry(p: PepPayment, may_verify: bool = True) -> str:
    if not p.url_id:                        # purchase never succeeded
        p.transition_from_pending(status=PepPayment.FAILED)
        return PepPayment.FAILED
    q = client.inquiry(p.invoice)
    status = (q.get("data") or {}).get("status")
    if q["resultCode"] != 0 or status is None:
        return PepPayment.PENDING
    status = int(status)
    if status == 0:                         # paid, not verified yet
        return settle(p) if may_verify else PepPayment.PENDING
    if status in (13029, 13034):
        return _mark_paid_and_deliver(p)
    if status in (13016, 13025, 13033):
        p.transition_from_pending(status=PepPayment.FAILED)
        return p.status
    return PepPayment.PENDING               # 2 = unknown → later


def _mark_paid_and_deliver(p: PepPayment, **extra) -> str:
    if not p.transition_from_pending(status=PepPayment.PAID, **extra):
        return p.status                     # another request already handled it
    try:
        fulfill(p)
        return PepPayment.PAID
    except Exception:                       # noqa: BLE001 — any fulfilment failure must reverse
        log.exception("fulfilment failed, reversing %s", p.invoice)
        r = client.reverse(p.invoice, p.url_id)
        if r["resultCode"] == 0:
            PepPayment.objects.filter(pk=p.pk).update(status=PepPayment.REVERSED)
            return PepPayment.REVERSED
        log.critical("reverse failed, refund manually %s code=%s", p.invoice, r["resultCode"])
        return PepPayment.PAID
