"""Free real-time notification providers for VitalLink (FCM HTTP v1 + SMTP Email)."""

from __future__ import annotations

import asyncio
import json
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from typing import Any

import httpx
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2 import service_account

FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"

_cred_lock = asyncio.Lock()
_cred_cache: dict[str, service_account.Credentials] = {}


def parse_service_account(raw: str) -> dict[str, Any]:
    """Parse and validate a Firebase service account JSON string."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Firebase service account JSON is empty")
    try:
        info = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid Firebase service account JSON: {exc.msg}") from exc
    if not isinstance(info, dict):
        raise ValueError("Firebase service account JSON must be a JSON object")
    required = ("type", "project_id", "private_key", "client_email")
    missing = [k for k in required if not str(info.get(k, "")).strip()]
    if missing:
        raise ValueError(f"Firebase service account JSON missing required fields: {', '.join(missing)}")
    if info.get("type") != "service_account":
        raise ValueError("Firebase JSON must have type='service_account'")
    return info


async def _get_fcm_access_token(info: dict[str, Any]) -> tuple[str, str]:
    """Return (project_id, oauth2_bearer_token) using cached Google credentials."""
    project_id = str(info["project_id"]).strip()
    cache_key = f"{project_id}:{info.get('client_email')}:{info.get('private_key_id', '')}"

    async with _cred_lock:
        creds = _cred_cache.get(cache_key)
        if creds is None:
            creds = service_account.Credentials.from_service_account_info(info, scopes=[FCM_SCOPE])
            _cred_cache[cache_key] = creds
        if not creds.valid or creds.expired or not creds.token:
            await asyncio.to_thread(creds.refresh, GoogleAuthRequest())
        if not creds.token:
            raise RuntimeError("Failed to obtain OAuth2 access token for Firebase Messaging")
        return project_id, creds.token


async def send_fcm_push(
    service_account_json: str,
    device_token: str,
    title: str,
    body: str,
    data: dict[str, Any],
    channel_id: str = "vitallink-emergency",
) -> dict[str, Any]:
    """Send a real push notification via Firebase Cloud Messaging HTTP v1 API (free tier)."""
    token = (device_token or "").strip()
    if not token:
        raise ValueError("Target FCM device token is empty")
    info = parse_service_account(service_account_json)
    project_id, access_token = await _get_fcm_access_token(info)

    str_data = {str(k): "" if v is None else str(v) for k, v in data.items()}
    payload = {
        "message": {
            "token": token,
            "notification": {
                "title": title[:120],
                "body": body[:500],
            },
            "data": str_data,
            "android": {
                "priority": "HIGH",
                "ttl": "60s",
                "notification": {
                    "channel_id": channel_id,
                    "sound": "default",
                    "default_vibrate_timings": True,
                    "visibility": "PUBLIC",
                },
            },
        }
    }

    url = f"https://fcm.googleapis.com/v1/projects/{project_id}/messages:send"
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(
            url,
            headers={
                "Authorization": f"Bearer {access_token}",
                "Content-Type": "application/json; charset=UTF-8",
            },
            json=payload,
        )

    if resp.status_code == 200:
        body_json = resp.json()
        msg_name = body_json.get("name", "")
        if not msg_name:
            raise RuntimeError("FCM returned HTTP 200 without a message reference")
        return {"message_id": msg_name, "unregistered": False}

    err_detail = resp.text[:300]
    unregistered = False
    try:
        err_obj = resp.json().get("error", {})
        status = err_obj.get("status", "")
        message = err_obj.get("message", "")
        details = err_obj.get("details", [])
        fcm_code = ""
        for d in details:
            if isinstance(d, dict) and d.get("errorCode"):
                fcm_code = str(d["errorCode"])
                break
        if fcm_code in ("UNREGISTERED", "INVALID_ARGUMENT") or status == "NOT_FOUND":
            unregistered = fcm_code == "UNREGISTERED" or status == "NOT_FOUND"
        err_detail = f"FCM {resp.status_code} ({fcm_code or status}): {message}"[:240]
    except Exception:
        pass

    err = RuntimeError(err_detail)
    setattr(err, "unregistered", unregistered)
    raise err


def send_smtp_email(
    host: str,
    port: int,
    username: str,
    password: str,
    from_email: str,
    to_email: str,
    subject: str,
    html: str,
    text_body: str,
) -> dict[str, str]:
    """Send an email via free SMTP (Gmail App Password, Outlook, or custom SMTP) and verify acceptance."""
    host = (host or "").strip()
    username = (username or "").strip()
    password = (password or "").strip()
    sender = (from_email or username).strip()
    recipient = (to_email or "").strip()

    if not (host and username and password and sender and recipient):
        raise RuntimeError("SMTP email is not configured (set SMTP host, username, password, and recipient)")

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient
    msg["Date"] = formatdate(localtime=False)
    msg_id = make_msgid(domain=sender.split("@")[-1] if "@" in sender else "vitallink.local")
    msg["Message-ID"] = msg_id
    msg.set_content(text_body)
    msg.add_alternative(html, subtype="html")

    ctx = ssl.create_default_context()
    if int(port) == 465:
        with smtplib.SMTP_SSL(host, int(port), context=ctx, timeout=15) as srv:
            srv.ehlo()
            srv.login(username, password)
            refused = srv.send_message(msg)
    else:
        with smtplib.SMTP(host, int(port), timeout=15) as srv:
            srv.ehlo()
            srv.starttls(context=ctx)
            srv.ehlo()
            srv.login(username, password)
            refused = srv.send_message(msg)

    if refused:
        first_err = next(iter(refused.values()))
        raise RuntimeError(f"SMTP server refused recipient {recipient}: {first_err}")

    return {
        "message_id": msg_id,
        "detail": f"Accepted by SMTP server {host}:{port} (Message-ID: {msg_id})",
    }
