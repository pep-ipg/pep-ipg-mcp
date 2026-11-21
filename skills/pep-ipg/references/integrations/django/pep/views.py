# pep/views.py
# Checkout template: <form method="post" action="{% url 'pep-pay' order.id %}">{% csrf_token %}<button>پرداخت</button></form>
import logging

from django.http import HttpResponseNotFound, HttpResponseRedirect
from django.shortcuts import get_object_or_404, redirect
from django.urls import reverse
from django.views.decorators.http import require_GET, require_POST

from . import client, settlement
from .models import PepPayment

log = logging.getLogger("pep")


@require_POST
def pay(request, order_id: int):
    from django.apps import apps

    Order = apps.get_model("shop", "Order")  # change to your app/model
    order = get_object_or_404(Order, pk=order_id)
    p = PepPayment.objects.create(order_id=order.pk, invoice=client.new_invoice(),
                                  amount_rial=int(order.amount_rial))  # Rial, integer. Toman × 10.

    r = client.purchase(p.invoice, p.amount_rial, request.build_absolute_uri(reverse("pep-callback")),
                        mobile=getattr(order, "mobile", "") or "", description=f"order {order.pk}")
    data = r.get("data") or {}
    if r["resultCode"] != 0 or not data.get("url"):
        PepPayment.objects.filter(pk=p.pk).update(status=PepPayment.FAILED)
        log.error("purchase failed %s code=%s msg=%s", p.invoice, r["resultCode"], r.get("resultMsg"))
        return redirect(f"/orders/{order.pk}/?payment_error={r['resultCode']}")
    PepPayment.objects.filter(pk=p.pk).update(url_id=data["urlId"])

    resp = HttpResponseRedirect(data["url"])
    # The gateway checks the Referer (13402): never send "no-referrer" on the way to the payment page.
    resp["Referrer-Policy"] = "origin-when-cross-origin"
    return resp


@require_GET
def callback(request):
    p = PepPayment.objects.filter(invoice=request.GET.get("invoiceId", "")).first()
    if not p:
        return HttpResponseNotFound("Unknown payment")
    status = request.GET.get("status", "").lower()
    if p.status == PepPayment.PENDING:
        if status == "success":
            settlement.settle(p)
        elif status != "unknown":            # failed / cancel / expire
            p.transition_from_pending(status=PepPayment.FAILED)
        # unknown → pep_reconcile decides
    p.refresh_from_db()
    return redirect(f"/orders/{p.order_id}/?payment={p.status}")
