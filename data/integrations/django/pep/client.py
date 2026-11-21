# pep/client.py — Dorsa client: token cache, purchase, verify, inquiry, reverse.
# settings.py: PEP_BASE_URL, PEP_USERNAME, PEP_PASSWORD, PEP_TERMINAL (read them from the environment)
import base64
import json
import random
import time
from datetime import date

import requests
from django.conf import settings
from django.core.cache import cache

TIMEOUT = 15
# The call did not reach a decision; retry later, never treat as failed.
RETRYABLE = {500, 13005, 13084, 13085, 13087, 13090, 13091, 13096, 13097}
AUTH_CODES = {401, 13001, 13002, 13004, 13008}


def _post(path: str, data: dict, token: str | None = None) -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    res = requests.post(settings.PEP_BASE_URL.rstrip("/") + path, json=data, headers=headers, timeout=TIMEOUT)
    try:
        body = res.json()
    except ValueError:
        body = {"resultCode": 500, "resultMsg": res.text[:200]}
    if res.status_code == 401:
        body["resultCode"] = 401
    body["resultCode"] = int(body.get("resultCode", 500))
    return body


def _token(force: bool = False) -> str:
    if force:
        cache.delete("pep_token")
    token = cache.get("pep_token")
    if token:
        return token
    body = _post("/token/getToken", {"username": settings.PEP_USERNAME, "password": settings.PEP_PASSWORD})
    if body["resultCode"] != 0 or not body.get("token"):
        raise RuntimeError(f"getToken failed: {body['resultCode']} {body.get('resultMsg', '')}")
    payload = body["token"].split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    cache.set("pep_token", body["token"], max(30, int(claims.get("exp", time.time() + 300) - time.time() - 30)))
    return body["token"]


def call(path: str, data: dict) -> dict:
    """Authenticated call with one re-login on an auth error. Network errors become resultCode 500."""
    try:
        body = _post(path, data, _token())
        if body["resultCode"] in AUTH_CODES:
            body = _post(path, data, _token(force=True))
        return body
    except (requests.RequestException, RuntimeError) as e:
        return {"resultCode": 500, "resultMsg": str(e)}


def purchase(invoice: str, amount_rial: int, callback_url: str, mobile: str = "", description: str = "") -> dict:
    if not isinstance(amount_rial, int) or amount_rial <= 0:
        raise ValueError("amount_rial must be a positive integer (Rial)")
    return call("/api/payment/purchase", {
        "invoice": invoice,
        "invoiceDate": date.today().strftime("%Y/%m/%d"),
        "amount": amount_rial,
        "callbackApi": callback_url,
        "mobileNumber": mobile,
        "serviceCode": "8",
        "serviceType": "PURCHASE",
        "terminalNumber": int(settings.PEP_TERMINAL),
        "description": description,
    })


def verify_payment(invoice: str, url_id: str) -> dict:
    return call("/api/payment/verify-payment", {"invoice": invoice, "urlId": url_id, "checkVerify": True})


def inquiry(invoice: str) -> dict:
    return call("/api/payment/payment-inquiry", {"invoiceId": invoice, "checkVerify": True})


def reverse(invoice: str, url_id: str) -> dict:
    return call("/api/payment/reverse-transactions", {"invoice": invoice, "urlId": url_id})


def new_invoice() -> str:
    """Unique numeric invoice per payment attempt (a retry needs a new invoice, otherwise 13003)."""
    return f"{int(time.time() * 1000)}{random.randint(0, 999):03d}"
