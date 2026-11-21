# pep/urls.py — include in your root urls: path("", include("pep.urls"))
from django.urls import path

from . import views

urlpatterns = [
    path("pay/<int:order_id>/", views.pay, name="pep-pay"),
    # The gateway sends the user back with GET ?invoiceId=&status=&referenceNumber=&trackId=
    path("payment/callback/", views.callback, name="pep-callback"),
]
