import asyncio
import logging
import os
import random
import secrets
import uuid
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal, Optional

import bcrypt
import httpx
import jwt
from dotenv import load_dotenv
from fastapi import APIRouter, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import BaseModel, EmailStr, Field
from pymongo import ASCENDING, DESCENDING, IndexModel
from starlette.middleware.cors import CORSMiddleware

from local_db import LocalAsyncClient
from notifications_service import parse_service_account, send_fcm_push, send_smtp_email

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / ".env")

logger = logging.getLogger("vitallink")
logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")

DATA_DIR = Path(os.environ.get("VITALLINK_DATA_DIR") or ROOT_DIR)
DATA_DIR.mkdir(parents=True, exist_ok=True)

MONGO_URL = os.environ.get("MONGO_URL", "").strip()
DB_NAME = os.environ.get("DB_NAME", "vitallink").strip() or "vitallink"

if MONGO_URL.startswith(("mongodb://", "mongodb+srv://")):
    client: Any = AsyncIOMotorClient(MONGO_URL)
else:
    db_file = Path(os.environ.get("VITALLINK_DB_PATH") or (DATA_DIR / "vitallink.db"))
    logger.info("Using persistent local SQLite store at %s", db_file)
    client = LocalAsyncClient(db_file)

db = client[DB_NAME]


def _resolve_jwt_secret() -> str:
    env_secret = os.environ.get("JWT_SECRET", "").strip()
    if env_secret:
        return env_secret
    secret_file = DATA_DIR / ".jwt_secret"
    if secret_file.exists():
        return secret_file.read_text(encoding="utf-8").strip()
    generated = secrets.token_urlsafe(48)
    secret_file.write_text(generated, encoding="utf-8")
    return generated


JWT_SECRET = _resolve_jwt_secret()
JWT_TTL_DAYS = 7
DEVICE_ONLINE_SECONDS = 30
EMERGENT_SESSION_URL = "https://api.emergent.sh/auth/v1/env/oauth/session-data"

INDEXES: dict[str, list[IndexModel]] = {
    "users": [
        IndexModel([("email", ASCENDING)], name="email", unique=True),
        IndexModel([("user_id", ASCENDING)], name="user_id", unique=True),
        IndexModel([("device_key", ASCENDING)], name="device_key"),
    ],
    "user_sessions": [
        IndexModel([("session_token", ASCENDING)], name="session_token", unique=True),
        IndexModel([("user_id", ASCENDING)], name="user_id"),
        IndexModel([("expires_at", ASCENDING)], name="expires_ttl", expireAfterSeconds=0),
    ],
    "readings": [IndexModel([("user_id", ASCENDING), ("source", ASCENDING), ("timestamp", DESCENDING)], name="user_src_ts")],
    "alerts": [IndexModel([("user_id", ASCENDING), ("timestamp", DESCENDING)], name="user_ts")],
    "contacts": [IndexModel([("user_id", ASCENDING), ("kind", ASCENDING)], name="user_kind")],
    "dispatches": [IndexModel([("user_id", ASCENDING), ("timestamp", DESCENDING)], name="user_ts")],
    "push_devices": [
        IndexModel([("token_id", ASCENDING)], name="token_id", unique=True),
        IndexModel([("user_id", ASCENDING)], name="user_id"),
    ],
    "pairing_codes": [
        IndexModel([("code", ASCENDING)], name="code", unique=True),
        IndexModel([("user_id", ASCENDING)], name="user_id"),
    ],
}


async def ensure_indexes() -> None:
    for collection, models in INDEXES.items():
        for model in models:
            try:
                await db[collection].create_indexes([model])
            except Exception as exc:
                logger.error("ensure_indexes(%s.%s): %s", collection, model.document["name"], exc)


app = FastAPI(title="VitalLink API")
api = APIRouter(prefix="/api")

_user_locks: dict[str, asyncio.Lock] = {}


def _get_user_lock(user_id: str) -> asyncio.Lock:
    lock = _user_locks.get(user_id)
    if lock is None:
        lock = asyncio.Lock()
        _user_locks[user_id] = lock
    return lock


class VitalsConnectionManager:
    """Tracks active WebSocket subscribers per user_id for sub-second vitals and alert delivery."""

    def __init__(self) -> None:
        self._connections: dict[str, set[WebSocket]] = {}

    async def connect(self, user_id: str, ws: WebSocket) -> None:
        await ws.accept()
        self._connections.setdefault(user_id, set()).add(ws)

    def disconnect(self, user_id: str, ws: WebSocket) -> None:
        conns = self._connections.get(user_id)
        if not conns:
            return
        conns.discard(ws)
        if not conns:
            self._connections.pop(user_id, None)

    async def broadcast(self, user_id: str, payload: dict[str, Any]) -> None:
        conns = list(self._connections.get(user_id, ()))
        if not conns:
            return
        stale: list[WebSocket] = []
        for ws in conns:
            try:
                await ws.send_json(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.disconnect(user_id, ws)


ws_manager = VitalsConnectionManager()


@app.get("/health", include_in_schema=False)
@app.head("/health", include_in_schema=False)
async def health():
    return {"status": "ok"}


@api.get("/")
async def api_root():
    return {"status": "ok", "service": "VitalLink API"}


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


DEFAULT_THRESHOLDS = {
    "hr_min": 50,
    "hr_max": 120,
    "temp_min": 35.5,
    "temp_max": 38.0,
    "spo2_min": 92,
    "battery_min_v": 3.4,
}


# ---------------- Models ----------------
class RegisterIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    name: str = Field(min_length=1, max_length=80)


class LoginIn(BaseModel):
    email: EmailStr
    password: str


class SessionIn(BaseModel):
    session_id: str


class ProfileIn(BaseModel):
    name: Optional[str] = None
    date_of_birth: Optional[str] = None
    blood_type: Optional[str] = None
    conditions: Optional[str] = None
    medications: Optional[str] = None
    allergies: Optional[str] = None
    phone: Optional[str] = None


class ThresholdsIn(BaseModel):
    hr_min: float = Field(ge=20, le=200)
    hr_max: float = Field(ge=40, le=250)
    temp_min: float = Field(ge=30, le=40)
    temp_max: float = Field(ge=35, le=43)
    spo2_min: float = Field(ge=70, le=100)
    battery_min_v: float = Field(ge=2.5, le=4.5)


class SettingsIn(BaseModel):
    demo_mode: Optional[bool] = None
    auto_notify: Optional[bool] = None
    auto_notify_warnings: Optional[bool] = None
    auto_sms_on_critical: Optional[bool] = None
    alert_cooldown_seconds: Optional[int] = Field(default=None, ge=10, le=3600)
    dispatch_cooldown_seconds: Optional[int] = Field(default=None, ge=30, le=3600)


class NotificationSettingsIn(BaseModel):
    smtp_host: Optional[str] = None
    smtp_port: Optional[int] = Field(default=None, ge=1, le=65535)
    smtp_username: Optional[str] = None
    smtp_password: Optional[str] = None
    smtp_from_email: Optional[str] = None
    fcm_service_account_json: Optional[str] = None
    notify_patient_push: Optional[bool] = None


class TestEmailIn(BaseModel):
    to_email: Optional[EmailStr] = None


class TestPushIn(BaseModel):
    token_id: Optional[str] = None
    token: Optional[str] = None


class PushTokenIn(BaseModel):
    token: str = Field(min_length=10, max_length=4096)
    platform: Literal["android", "ios", "web"] = "android"
    device_name: Optional[str] = Field(default=None, max_length=100)
    role: Literal["patient", "contact"] = "patient"
    contact_id: Optional[str] = None


class PairPushIn(BaseModel):
    pairing_code: str = Field(min_length=4, max_length=32)
    token: str = Field(min_length=10, max_length=4096)
    platform: Literal["android", "ios", "web"] = "android"
    device_name: Optional[str] = Field(default=None, max_length=100)


class ReadingIn(BaseModel):
    heart_rate: Optional[float] = Field(default=None, ge=0, le=300)
    temperature: Optional[float] = Field(default=None, ge=20, le=50)
    battery_voltage: Optional[float] = Field(default=None, ge=0, le=6)
    spo2: Optional[float] = Field(default=None, ge=0, le=100)
    extras: Optional[dict[str, Any]] = None
    firmware: Optional[str] = None


class BluetoothReadingIn(ReadingIn):
    ble_device_name: Optional[str] = Field(default=None, max_length=120)
    ble_device_id: Optional[str] = Field(default=None, max_length=120)
    rssi: Optional[int] = Field(default=None, ge=-127, le=20)
    recorded_at: Optional[str] = Field(default=None, max_length=64)


class BluetoothBatchIn(BaseModel):
    readings: list[BluetoothReadingIn] = Field(min_length=1, max_length=200)


class ContactIn(BaseModel):
    kind: Literal["person", "hospital"] = "person"
    name: str = Field(min_length=1, max_length=100)
    relation: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[EmailStr] = None
    notify_sms: bool = True
    notify_call: bool = False
    notify_email: bool = True
    notify_push: bool = True


class DispatchIn(BaseModel):
    message: str = Field(default="", max_length=500)
    include_vitals: bool = True
    client_channels_handled: bool = False
    client_platform: Optional[str] = None


class ClientChannelResultIn(BaseModel):
    channel: Literal["sms", "call", "local_notification", "email"]
    contact_id: Optional[str] = None
    name: str = Field(min_length=1, max_length=120)
    to: str = Field(default="", max_length=160)
    status: Literal["sent", "delivered", "call_initiated", "composer_opened", "dialer_opened", "failed"]
    ref: Optional[str] = None
    detail: Optional[str] = None
    error: Optional[str] = None
    timestamp: Optional[str] = None


class ClientDispatchResultsIn(BaseModel):
    results: list[ClientChannelResultIn]


class OfflineIncidentSyncIn(BaseModel):
    timestamp: str
    trigger: Literal["manual", "auto"] = "auto"
    message: str = Field(default="", max_length=500)
    reading: Optional[dict[str, Any]] = None
    results: list[ClientChannelResultIn] = Field(default_factory=list)
    redispatch_online_channels: bool = False


# ---------------- Auth helpers ----------------
def public_user(u: dict) -> dict:
    return {
        "user_id": u["user_id"],
        "email": u["email"],
        "name": u.get("name", ""),
        "picture": u.get("picture"),
        "patient_id": u["patient_id"],
        "date_of_birth": u.get("date_of_birth"),
        "blood_type": u.get("blood_type"),
        "conditions": u.get("conditions"),
        "medications": u.get("medications"),
        "allergies": u.get("allergies"),
        "phone": u.get("phone"),
        "thresholds": u.get("thresholds", DEFAULT_THRESHOLDS),
        "demo_mode": u.get("demo_mode", True),
        "auto_notify": u.get("auto_notify", False),
        "auto_notify_warnings": u.get("auto_notify_warnings", False),
        "auto_sms_on_critical": u.get("auto_sms_on_critical", False),
        "alert_cooldown_seconds": int(u.get("alert_cooldown_seconds", 60)),
        "dispatch_cooldown_seconds": int(u.get("dispatch_cooldown_seconds", 180)),
    }


def new_user_doc(email: str, name: str, **extra) -> dict:
    return {
        "user_id": f"user_{uuid.uuid4().hex[:12]}",
        "email": email,
        "name": name,
        "patient_id": "VL-" + secrets.token_hex(3).upper(),
        "thresholds": dict(DEFAULT_THRESHOLDS),
        "demo_mode": True,
        "auto_notify": False,
        "auto_notify_warnings": False,
        "auto_sms_on_critical": False,
        "alert_cooldown_seconds": 60,
        "dispatch_cooldown_seconds": 180,
        "device_key": "vl_" + secrets.token_urlsafe(24),
        "created_at": iso(now()),
        **extra,
    }


def make_jwt(user_id: str) -> str:
    return jwt.encode({"sub": user_id, "exp": now() + timedelta(days=JWT_TTL_DAYS), "iat": now()}, JWT_SECRET, algorithm="HS256")


async def current_user(authorization: Optional[str]) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Not authenticated")
    token = authorization[7:]
    user_id = None
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=["HS256"])["sub"]
    except jwt.InvalidTokenError:
        sess = await db.user_sessions.find_one({"session_token": token}, {"_id": 0})
        if sess:
            exp = sess["expires_at"]
            if isinstance(exp, str):
                exp = datetime.fromisoformat(exp)
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            if exp > now():
                user_id = sess["user_id"]
    if not user_id:
        raise HTTPException(401, "Invalid or expired session")
    user = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not user:
        raise HTTPException(401, "User not found")
    return user


# ---------------- Auth routes ----------------
@api.post("/auth/register")
async def register(body: RegisterIn):
    email = body.email.lower()
    if await db.users.find_one({"email": email}):
        raise HTTPException(409, "Email already registered")
    doc = new_user_doc(email, body.name.strip(), password_hash=bcrypt.hashpw(body.password.encode(), bcrypt.gensalt()).decode())
    await db.users.insert_one(doc)
    return {"token": make_jwt(doc["user_id"]), "user": public_user(doc)}


@api.post("/auth/login")
async def login(body: LoginIn):
    u = await db.users.find_one({"email": body.email.lower()}, {"_id": 0})
    if not u or not u.get("password_hash") or not bcrypt.checkpw(body.password.encode(), u["password_hash"].encode()):
        raise HTTPException(401, "Invalid email or password")
    return {"token": make_jwt(u["user_id"]), "user": public_user(u)}


@api.post("/auth/session")
async def google_session(body: SessionIn):
    async with httpx.AsyncClient(timeout=15) as hc:
        r = await hc.get(EMERGENT_SESSION_URL, headers={"X-Session-ID": body.session_id})
    if r.status_code != 200:
        raise HTTPException(401, "Invalid session")
    data = r.json()
    email = data["email"].lower()
    u = await db.users.find_one({"email": email}, {"_id": 0})
    if not u:
        u = new_user_doc(email, data.get("name") or email.split("@")[0], picture=data.get("picture"))
        await db.users.insert_one(dict(u))
        u.pop("_id", None)
    elif data.get("picture") and not u.get("picture"):
        await db.users.update_one({"user_id": u["user_id"]}, {"$set": {"picture": data["picture"]}})
    token = data["session_token"]
    await db.user_sessions.update_one(
        {"session_token": token},
        {"$set": {"session_token": token, "user_id": u["user_id"], "expires_at": now() + timedelta(days=7), "created_at": now()}},
        upsert=True,
    )
    return {"session_token": token, "token": token, "user": public_user(u)}


@api.get("/auth/me")
async def me(authorization: Optional[str] = Header(None)):
    return public_user(await current_user(authorization))


@api.post("/auth/logout")
async def logout(authorization: Optional[str] = Header(None)):
    if authorization and authorization.startswith("Bearer "):
        await db.user_sessions.delete_one({"session_token": authorization[7:]})
    return {"ok": True}


# ---------------- Profile & settings ----------------
@api.put("/profile")
async def update_profile(body: ProfileIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    upd = {k: v for k, v in body.model_dump().items() if v is not None}
    if upd:
        await db.users.update_one({"user_id": u["user_id"]}, {"$set": upd})
    return public_user({**u, **upd})


@api.put("/settings/thresholds")
async def update_thresholds(body: ThresholdsIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    if body.hr_min >= body.hr_max or body.temp_min >= body.temp_max:
        raise HTTPException(422, "Minimum must be lower than maximum")
    t = body.model_dump()
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": {"thresholds": t}})
    return public_user({**u, "thresholds": t})


@api.put("/settings")
async def update_settings(body: SettingsIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    upd = {k: v for k, v in body.model_dump().items() if v is not None}
    if upd:
        await db.users.update_one({"user_id": u["user_id"]}, {"$set": upd})
    return public_user({**u, **upd})


def _load_fcm_env_json() -> str:
    raw = os.environ.get("FCM_SERVICE_ACCOUNT_JSON", "").strip()
    if raw:
        return raw
    sa_path = (os.environ.get("FCM_SERVICE_ACCOUNT_PATH") or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS") or "").strip()
    if sa_path and Path(sa_path).is_file():
        return Path(sa_path).read_text(encoding="utf-8")
    return ""


def _notif_cfg(u: dict) -> dict[str, Any]:
    saved = u.get("notification_settings") or {}

    def val(key: str, env_key: str, default: Any = "") -> Any:
        v = saved.get(key)
        if v is not None and str(v).strip() != "":
            return v
        ev = os.environ.get(env_key)
        return ev if ev not in (None, "") else default

    port_raw = val("smtp_port", "SMTP_PORT", 587)
    try:
        smtp_port = int(port_raw)
    except (TypeError, ValueError):
        smtp_port = 587

    fcm_json = str(saved.get("fcm_service_account_json") or "").strip() or _load_fcm_env_json()
    notify_patient_push = saved.get("notify_patient_push")

    return {
        "smtp_host": str(val("smtp_host", "SMTP_HOST", "")).strip(),
        "smtp_port": smtp_port,
        "smtp_username": str(val("smtp_username", "SMTP_USERNAME", "")).strip(),
        "smtp_password": str(val("smtp_password", "SMTP_PASSWORD", "")).strip(),
        "smtp_from_email": str(val("smtp_from_email", "SMTP_FROM_EMAIL", "")).strip(),
        "fcm_service_account_json": fcm_json,
        "notify_patient_push": True if notify_patient_push is None else bool(notify_patient_push),
    }


def _public_notif_cfg(u: dict) -> dict[str, Any]:
    cfg = _notif_cfg(u)
    smtp_ok = bool(cfg["smtp_host"] and cfg["smtp_username"] and cfg["smtp_password"])
    fcm_ok = False
    fcm_project_id = ""
    fcm_client_email = ""
    fcm_error = ""
    if cfg["fcm_service_account_json"]:
        try:
            info = parse_service_account(cfg["fcm_service_account_json"])
            fcm_ok = True
            fcm_project_id = str(info.get("project_id", ""))
            fcm_client_email = str(info.get("client_email", ""))
        except ValueError as exc:
            fcm_error = str(exc)

    return {
        "smtp_configured": smtp_ok,
        "smtp_host": cfg["smtp_host"],
        "smtp_port": cfg["smtp_port"],
        "smtp_username": cfg["smtp_username"],
        "smtp_from_email": cfg["smtp_from_email"] or cfg["smtp_username"],
        "has_smtp_password": bool(cfg["smtp_password"]),
        "fcm_configured": fcm_ok,
        "fcm_project_id": fcm_project_id,
        "fcm_client_email": fcm_client_email,
        "fcm_error": fcm_error,
        "has_fcm_service_account": bool(cfg["fcm_service_account_json"]),
        "notify_patient_push": cfg["notify_patient_push"],
    }


@api.get("/settings/notifications")
async def get_notification_settings(authorization: Optional[str] = Header(None)):
    return _public_notif_cfg(await current_user(authorization))


@api.put("/settings/notifications")
async def update_notification_settings(body: NotificationSettingsIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    cur = dict(u.get("notification_settings") or {})
    if body.fcm_service_account_json is not None and body.fcm_service_account_json.strip():
        parse_service_account_val = body.fcm_service_account_json.strip()
        try:
            parse_service_account(parse_service_account_val)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    for k, v in body.model_dump().items():
        if v is not None:
            cur[k] = v.strip() if isinstance(v, str) else v
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": {"notification_settings": cur}})
    return _public_notif_cfg({**u, "notification_settings": cur})


@api.post("/settings/notifications/test-email")
async def test_email_channel(body: TestEmailIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    cfg = _notif_cfg(u)
    if not (cfg["smtp_host"] and cfg["smtp_username"] and cfg["smtp_password"]):
        raise HTTPException(400, "SMTP email is not configured yet (set SMTP host, username, and App Password)")
    recipient = str(body.to_email or cfg["smtp_from_email"] or cfg["smtp_username"] or u["email"])
    try:
        res = await asyncio.to_thread(
            send_smtp_email,
            cfg["smtp_host"],
            cfg["smtp_port"],
            cfg["smtp_username"],
            cfg["smtp_password"],
            cfg["smtp_from_email"] or cfg["smtp_username"],
            recipient,
            f"VitalLink SMTP Verification ({u.get('patient_id')})",
            f"<p>Your free SMTP emergency email channel for <b>{u.get('name')}</b> ({u.get('patient_id')}) is configured and working.</p><p>Timestamp: {iso(now())}</p>",
            f"Your free SMTP emergency email channel for {u.get('name')} ({u.get('patient_id')}) is configured and working. Timestamp: {iso(now())}",
        )
        return {"ok": True, "to": recipient, **res}
    except Exception as exc:
        raise HTTPException(502, f"SMTP verification failed: {str(exc)[:240]}") from exc


@api.post("/settings/notifications/test-fcm")
async def test_fcm_channel(body: TestPushIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    cfg = _notif_cfg(u)
    if not cfg["fcm_service_account_json"]:
        raise HTTPException(400, "Firebase service account JSON is not configured yet")
    target_token = (body.token or "").strip()
    target_doc = None
    if not target_token and body.token_id:
        target_doc = await db.push_devices.find_one({"user_id": u["user_id"], "token_id": body.token_id}, {"_id": 0})
        if not target_doc:
            raise HTTPException(404, "Registered push device not found")
        target_token = target_doc["token"]
    if not target_token:
        target_doc = await db.push_devices.find_one({"user_id": u["user_id"], "active": True}, {"_id": 0})
        if target_doc:
            target_token = target_doc["token"]
    if not target_token:
        raise HTTPException(400, "No FCM device token provided or registered yet")
    try:
        res = await send_fcm_push(
            cfg["fcm_service_account_json"],
            target_token,
            f"VitalLink Push Test ({u.get('patient_id')})",
            "Real-time Firebase Cloud Messaging emergency alerts are active on this device.",
            {
                "type": "test_push",
                "patient_name": u.get("name", ""),
                "patient_id": u["patient_id"],
                "emergency_type": "Test Verification",
                "timestamp": iso(now()),
            },
        )
        return {"ok": True, **res}
    except Exception as exc:
        if getattr(exc, "unregistered", False) and target_doc:
            await db.push_devices.update_one({"token_id": target_doc["token_id"]}, {"$set": {"active": False}})
        raise HTTPException(502, f"FCM push test failed: {str(exc)[:240]}") from exc


# ---------------- Push Device Registration & Contact Pairing ----------------
async def _upsert_push_device(
    user_id: str,
    token: str,
    platform: str,
    device_name: Optional[str],
    role: str,
    contact_id: Optional[str],
) -> dict[str, Any]:
    clean_token = token.strip()
    existing = await db.push_devices.find_one({"user_id": user_id, "token": clean_token}, {"_id": 0})
    ts = iso(now())
    if existing:
        upd = {
            "platform": platform,
            "device_name": (device_name or existing.get("device_name") or f"{platform.title()} Device").strip(),
            "role": role,
            "contact_id": contact_id,
            "active": True,
            "updated_at": ts,
        }
        await db.push_devices.update_one({"token_id": existing["token_id"]}, {"$set": upd})
        return {**existing, **upd}
    doc = {
        "token_id": f"pdev_{uuid.uuid4().hex[:12]}",
        "user_id": user_id,
        "token": clean_token,
        "platform": platform,
        "device_name": (device_name or f"{platform.title()} Device").strip(),
        "role": role,
        "contact_id": contact_id,
        "active": True,
        "created_at": ts,
        "updated_at": ts,
    }
    await db.push_devices.insert_one(dict(doc))
    return doc


@api.get("/devices/push-tokens")
async def list_push_devices(authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    rows = await db.push_devices.find({"user_id": u["user_id"]}, {"_id": 0}).sort("updated_at", -1).to_list(100)
    return [
        {
            **r,
            "token_preview": f"{r['token'][:10]}...{r['token'][-6:]}" if len(r.get("token", "")) > 20 else r.get("token", ""),
        }
        for r in rows
    ]


@api.post("/devices/push-token")
async def register_push_device(body: PushTokenIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    if body.contact_id:
        contact = await db.contacts.find_one({"user_id": u["user_id"], "contact_id": body.contact_id}, {"_id": 0})
        if not contact:
            raise HTTPException(404, "Contact not found")
    role = "contact" if body.contact_id else body.role
    doc = await _upsert_push_device(u["user_id"], body.token, body.platform, body.device_name, role, body.contact_id)
    return doc


@api.delete("/devices/push-token/{token_id}")
async def delete_push_device(token_id: str, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    await db.push_devices.delete_one({"user_id": u["user_id"], "token_id": token_id})
    return {"ok": True}


@api.post("/contacts/{contact_id}/pairing-code")
async def create_contact_pairing_code(contact_id: str, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    contact = await db.contacts.find_one({"user_id": u["user_id"], "contact_id": contact_id}, {"_id": 0})
    if not contact:
        raise HTTPException(404, "Contact not found")
    code = f"VL-{secrets.token_hex(2).upper()}-{secrets.token_hex(2).upper()}"
    expires_at = iso(now() + timedelta(hours=24))
    doc = {
        "code": code,
        "user_id": u["user_id"],
        "contact_id": contact_id,
        "contact_name": contact["name"],
        "patient_name": u.get("name", ""),
        "patient_id": u["patient_id"],
        "expires_at": expires_at,
        "created_at": iso(now()),
    }
    await db.pairing_codes.insert_one(dict(doc))
    return doc


@api.post("/push/pair")
async def pair_contact_push_device(body: PairPushIn):
    code = body.pairing_code.strip().upper()
    entry = await db.pairing_codes.find_one({"code": code}, {"_id": 0})
    if not entry:
        raise HTTPException(404, "Invalid pairing code")
    exp = datetime.fromisoformat(entry["expires_at"])
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    if exp <= now():
        raise HTTPException(410, "Pairing code has expired. Generate a new code from the patient app.")
    contact = await db.contacts.find_one({"user_id": entry["user_id"], "contact_id": entry["contact_id"]}, {"_id": 0})
    if not contact:
        raise HTTPException(404, "Linked emergency contact no longer exists")
    doc = await _upsert_push_device(
        entry["user_id"],
        body.token,
        body.platform,
        body.device_name or f"{contact['name']}'s {body.platform.title()}",
        "contact",
        entry["contact_id"],
    )
    return {
        "ok": True,
        "token_id": doc["token_id"],
        "patient_name": entry.get("patient_name"),
        "patient_id": entry.get("patient_id"),
        "contact_name": contact["name"],
    }


# ---------------- Device ----------------
def device_status(u: dict) -> dict:
    last = u.get("device_last_seen")
    online = False
    if last:
        last_dt = datetime.fromisoformat(last)
        if last_dt.tzinfo is None:
            last_dt = last_dt.replace(tzinfo=timezone.utc)
        online = (now() - last_dt).total_seconds() <= DEVICE_ONLINE_SECONDS
    return {
        "connected": online,
        "last_seen": last,
        "firmware": u.get("device_firmware"),
        "last_battery_voltage": u.get("device_last_battery"),
        "device_key": u["device_key"],
        "ingest_path": "/api/ingest",
        "bluetooth_sync_path": "/api/readings/bluetooth",
        "transport": u.get("device_transport") or "bluetooth",
        "ble_device_name": u.get("device_ble_name"),
        "ble_device_id": u.get("device_ble_id"),
        "online_window_seconds": DEVICE_ONLINE_SECONDS,
    }


@api.get("/device")
async def get_device(authorization: Optional[str] = Header(None)):
    return device_status(await current_user(authorization))


@api.post("/device/regenerate-key")
async def regen_key(authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    key = "vl_" + secrets.token_urlsafe(24)
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": {"device_key": key}})
    return device_status({**u, "device_key": key})


def evaluate(r: dict, t: dict) -> list[dict]:
    out = []
    hr, tp, sp, bv = r.get("heart_rate"), r.get("temperature"), r.get("spo2"), r.get("battery_voltage")
    if hr is not None and hr > t["hr_max"]:
        out.append(("heart_rate", "critical", f"Heart rate {hr:.0f} bpm above {t['hr_max']:.0f} bpm"))
    if hr is not None and 0 < hr < t["hr_min"]:
        out.append(("heart_rate", "critical", f"Heart rate {hr:.0f} bpm below {t['hr_min']:.0f} bpm"))
    if tp is not None and tp > t["temp_max"]:
        sev = "critical" if tp >= t["temp_max"] + 1.5 else "warning"
        out.append(("temperature", sev, f"Body temperature {tp:.1f}C above {t['temp_max']:.1f}C"))
    if tp is not None and tp < t["temp_min"]:
        sev = "critical" if tp <= t["temp_min"] - 1.0 else "warning"
        out.append(("temperature", sev, f"Body temperature {tp:.1f}C below {t['temp_min']:.1f}C"))
    if sp is not None and sp < t.get("spo2_min", 92):
        out.append(("spo2", "critical", f"SpO {sp:.0f}% below {t.get('spo2_min', 92):.0f}%"))
    if bv is not None and bv < t["battery_min_v"]:
        out.append(("battery", "info", f"Wristband battery low ({bv:.2f} V)"))
    return [{"metric": m, "severity": s, "message": msg} for m, s, msg in out]


async def _safe_auto_dispatch(u: dict, message: str, emergency_type: str, reading: dict[str, Any]) -> None:
    try:
        await run_dispatch(
            u,
            message,
            True,
            trigger="auto",
            emergency_type=emergency_type,
            reading_override=reading,
        )
    except HTTPException as exc:
        logger.warning("Auto-dispatch skipped for user %s: %s", u["user_id"], exc.detail)
    except Exception as exc:
        logger.exception("Auto-dispatch failed for user %s: %s", u["user_id"], exc)


def _parse_recorded_at(raw: Optional[str]) -> datetime:
    if not raw or not raw.strip():
        return now()
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError as exc:
        raise HTTPException(422, "Invalid recorded_at timestamp") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def store_reading(
    u: dict,
    data: dict,
    source: str,
    *,
    recorded_at: Optional[datetime] = None,
    create_alerts: bool = True,
    broadcast: bool = True,
) -> dict:
    t = u.get("thresholds", DEFAULT_THRESHOLDS)
    ts = recorded_at or now()
    found = evaluate(data, t)
    reading = {
        "reading_id": uuid.uuid4().hex,
        "user_id": u["user_id"],
        "source": source,
        "timestamp": iso(ts),
        **{k: data.get(k) for k in ("heart_rate", "temperature", "battery_voltage", "spo2")},
        "extras": data.get("extras") or {},
        "flags": [f["metric"] for f in found],
    }
    if data.get("transport"):
        reading["transport"] = data["transport"]
    if data.get("ble_device_name"):
        reading["ble_device_name"] = data["ble_device_name"]
    if data.get("ble_device_id"):
        reading["ble_device_id"] = data["ble_device_id"]

    alert_cooldown = int(u.get("alert_cooldown_seconds", 60))
    dispatch_cooldown = int(u.get("dispatch_cooldown_seconds", 180))
    created_alerts: list[dict[str, Any]] = []
    should_dispatch = False
    dispatch_summary = ""
    emergency_type = "Critical Vitals Alert"

    async with _get_user_lock(u["user_id"]):
        await db.readings.insert_one(dict(reading))
        if create_alerts:
            cutoff = iso(ts - timedelta(seconds=alert_cooldown))
            for f in found:
                dup = await db.alerts.find_one(
                    {"user_id": u["user_id"], "metric": f["metric"], "source": source, "timestamp": {"$gte": cutoff}}
                )
                if dup:
                    continue
                alert = {
                    "alert_id": uuid.uuid4().hex,
                    "user_id": u["user_id"],
                    "source": source,
                    "timestamp": iso(ts),
                    "reading_id": reading["reading_id"],
                    "acknowledged": False,
                    **f,
                }
                await db.alerts.insert_one(dict(alert))
                created_alerts.append(alert)

            if source == "device" and u.get("auto_notify"):
                allow_warning = bool(u.get("auto_notify_warnings"))
                triggerable = [
                    a
                    for a in created_alerts
                    if a["severity"] == "critical" or (allow_warning and a["severity"] == "warning")
                ]
                if triggerable:
                    disp_cutoff = iso(ts - timedelta(seconds=dispatch_cooldown))
                    recent_auto = await db.dispatches.find_one(
                        {"user_id": u["user_id"], "trigger": "auto", "timestamp": {"$gte": disp_cutoff}},
                        {"_id": 0},
                    )
                    if not recent_auto:
                        should_dispatch = True
                        emergency_type = ", ".join(a["metric"].replace("_", " ").upper() for a in triggerable)
                        dispatch_summary = "Automatic threshold breach: " + "; ".join(a["message"] for a in triggerable)

    if source == "device":
        fresh_user = await db.users.find_one({"user_id": u["user_id"]}, {"_id": 0}) or u
        if broadcast:
            await ws_manager.broadcast(
                u["user_id"],
                {
                    "type": "reading",
                    "reading": reading,
                    "device": device_status(fresh_user),
                    "alerts": created_alerts,
                },
            )
        if should_dispatch:
            asyncio.create_task(_safe_auto_dispatch(fresh_user, dispatch_summary, emergency_type, reading))

    return reading


def _has_sensor_metric(body: ReadingIn) -> bool:
    return any(
        val is not None
        for val in (body.heart_rate, body.temperature, body.battery_voltage, body.spo2)
    ) or bool(body.extras)


@api.post("/readings/bluetooth")
async def sync_bluetooth_reading(body: BluetoothReadingIn, authorization: Optional[str] = Header(None)):
    """Authenticated Bluetooth-to-backend sync endpoint for BLE wristband readings received by the VitalLink app."""
    u = await current_user(authorization)
    if not _has_sensor_metric(body):
        raise HTTPException(422, "At least one sensor metric is required")
    recorded_dt = _parse_recorded_at(body.recorded_at)
    data = {**body.model_dump(), "transport": "bluetooth"}
    upd: dict[str, Any] = {
        "device_last_seen": iso(now()),
        "device_transport": "bluetooth",
    }
    if body.firmware:
        upd["device_firmware"] = body.firmware
    if body.battery_voltage is not None:
        upd["device_last_battery"] = body.battery_voltage
    if body.ble_device_name:
        upd["device_ble_name"] = body.ble_device_name
    if body.ble_device_id:
        upd["device_ble_id"] = body.ble_device_id
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": upd})
    merged_user = {**u, **upd}
    r = await store_reading(merged_user, data, "device", recorded_at=recorded_dt)
    return {
        "ok": True,
        "reading": r,
        "reading_id": r["reading_id"],
        "flags": r["flags"],
        "timestamp": r["timestamp"],
        "device": device_status(merged_user),
    }


@api.post("/readings/bluetooth/batch")
async def sync_bluetooth_batch(body: BluetoothBatchIn, authorization: Optional[str] = Header(None)):
    """Backfills offline-buffered BLE wristband readings into history without flooding duplicate alerts."""
    u = await current_user(authorization)
    items: list[tuple[datetime, BluetoothReadingIn]] = []
    for entry in body.readings:
        if not _has_sensor_metric(entry):
            continue
        items.append((_parse_recorded_at(entry.recorded_at), entry))
    if not items:
        raise HTTPException(422, "No valid sensor readings in batch")
    items.sort(key=lambda pair: pair[0])

    latest_dt, latest_entry = items[-1]
    upd: dict[str, Any] = {"device_transport": "bluetooth"}
    existing_last = u.get("device_last_seen")
    existing_dt = _parse_recorded_at(existing_last) if existing_last else None
    if existing_dt is None or latest_dt >= existing_dt:
        upd["device_last_seen"] = iso(latest_dt)
        if latest_entry.firmware:
            upd["device_firmware"] = latest_entry.firmware
        if latest_entry.battery_voltage is not None:
            upd["device_last_battery"] = latest_entry.battery_voltage
        if latest_entry.ble_device_name:
            upd["device_ble_name"] = latest_entry.ble_device_name
        if latest_entry.ble_device_id:
            upd["device_ble_id"] = latest_entry.ble_device_id
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": upd})
    merged_user = {**u, **upd}

    saved = 0
    last_reading = None
    for idx, (dt, entry) in enumerate(items):
        is_last = idx == len(items) - 1
        data = {**entry.model_dump(), "transport": "bluetooth"}
        last_reading = await store_reading(
            merged_user,
            data,
            "device",
            recorded_at=dt,
            create_alerts=False,
            broadcast=is_last,
        )
        saved += 1

    return {
        "ok": True,
        "synced": saved,
        "latest_reading": last_reading,
        "device": device_status(merged_user),
    }


@api.post("/ingest")
async def ingest(body: ReadingIn, x_device_key: Optional[str] = Header(None)):
    """Endpoint for the ESP32 wristband. Send header X-Device-Key."""
    if not x_device_key:
        raise HTTPException(401, "Missing X-Device-Key")
    u = await db.users.find_one({"device_key": x_device_key}, {"_id": 0})
    if not u:
        raise HTTPException(401, "Unknown device key")
    data = body.model_dump()
    upd = {"device_last_seen": iso(now())}
    if body.firmware:
        upd["device_firmware"] = body.firmware
    if body.battery_voltage is not None:
        upd["device_last_battery"] = body.battery_voltage
    await db.users.update_one({"user_id": u["user_id"]}, {"$set": upd})
    r = await store_reading({**u, **upd}, data, "device")
    return {"ok": True, "reading_id": r["reading_id"], "flags": r["flags"], "timestamp": r["timestamp"]}


@api.post("/demo/tick")
async def demo_tick(authorization: Optional[str] = Header(None)):
    """Generates ONE simulated reading tagged source=demo. Never mixed with real device data or live alerts."""
    u = await current_user(authorization)
    if not u.get("demo_mode", True):
        raise HTTPException(409, "Demo mode is off")
    last = await db.readings.find_one({"user_id": u["user_id"], "source": "demo"}, {"_id": 0}, sort=[("timestamp", -1)])
    hr = (last or {}).get("heart_rate") or 74
    tp = (last or {}).get("temperature") or 36.7
    bv = (last or {}).get("battery_voltage") or 4.1
    sp = (last or {}).get("spo2") or 98
    hr = min(max(hr + random.uniform(-3, 3) + (74 - hr) * 0.15, 55), 105)
    if random.random() < 0.04:
        hr = random.uniform(124, 138)
    tp = min(max(tp + random.uniform(-0.05, 0.05) + (36.7 - tp) * 0.1, 36.1), 37.4)
    bv = bv - 0.0015 if bv > 3.55 else 4.15
    sp = min(max(sp + random.uniform(-0.6, 0.6) + (98 - sp) * 0.2, 94), 100)
    data = {"heart_rate": round(hr, 1), "temperature": round(tp, 2), "battery_voltage": round(bv, 3), "spo2": round(sp, 1)}
    await store_reading(u, data, "demo")
    return await _latest(u["user_id"], "demo")


async def _latest(user_id: str, source: str) -> dict:
    return await db.readings.find_one({"user_id": user_id, "source": source}, {"_id": 0}, sort=[("timestamp", -1)]) or {}


@api.get("/readings/latest")
async def latest(authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    st = device_status(u)
    device = await _latest(u["user_id"], "device")
    demo = await _latest(u["user_id"], "demo")
    mode = "live" if st["connected"] else ("demo" if u.get("demo_mode", True) else "offline")
    return {"mode": mode, "device": st, "latest_device": device or None, "latest_demo": demo or None}


RANGES = {"1h": timedelta(hours=1), "24h": timedelta(hours=24), "7d": timedelta(days=7), "30d": timedelta(days=30)}


@api.get("/readings")
async def readings(
    authorization: Optional[str] = Header(None),
    range: str = Query("24h", pattern="^(1h|24h|7d|30d)$"),
    source: str = Query("device", pattern="^(device|demo)$"),
    flagged: bool = False,
    limit: int = Query(300, ge=1, le=2000),
):
    u = await current_user(authorization)
    q: dict = {"user_id": u["user_id"], "source": source, "timestamp": {"$gte": iso(now() - RANGES[range])}}
    if flagged:
        q["flags.0"] = {"$exists": True}
    return await db.readings.find(q, {"_id": 0}).sort("timestamp", -1).limit(limit).to_list(limit)


@api.get("/alerts")
async def alerts(authorization: Optional[str] = Header(None), limit: int = Query(50, ge=1, le=200)):
    u = await current_user(authorization)
    return await db.alerts.find({"user_id": u["user_id"]}, {"_id": 0}).sort("timestamp", -1).limit(limit).to_list(limit)


@api.post("/alerts/{alert_id}/ack")
async def ack(alert_id: str, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    res = await db.alerts.update_one({"user_id": u["user_id"], "alert_id": alert_id}, {"$set": {"acknowledged": True}})
    if not res.matched_count:
        raise HTTPException(404, "Alert not found")
    return {"ok": True}


# ---------------- Real-time WebSocket Stream ----------------
@api.websocket("/ws/vitals")
async def ws_vitals(websocket: WebSocket, token: str = Query("")):
    try:
        u = await current_user(f"Bearer {token}")
    except HTTPException:
        await websocket.close(code=4401)
        return

    user_id = u["user_id"]
    await ws_manager.connect(user_id, websocket)
    try:
        latest_dev = await _latest(user_id, "device")
        active_alerts = await db.alerts.find(
            {"user_id": user_id, "source": "device", "acknowledged": False}, {"_id": 0}
        ).sort("timestamp", -1).limit(10).to_list(10)
        await websocket.send_json(
            {
                "type": "connected",
                "device": device_status(u),
                "latest_device": latest_dev or None,
                "alerts": active_alerts,
            }
        )
        while True:
            msg = await websocket.receive_text()
            if msg == "ping":
                await websocket.send_json({"type": "pong", "timestamp": iso(now())})
    except WebSocketDisconnect:
        ws_manager.disconnect(user_id, websocket)
    except Exception:
        ws_manager.disconnect(user_id, websocket)


# ---------------- Contacts ----------------
@api.get("/contacts")
async def list_contacts(authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    contacts = await db.contacts.find({"user_id": u["user_id"]}, {"_id": 0}).sort("created_at", 1).to_list(200)
    devices = await db.push_devices.find({"user_id": u["user_id"], "active": True}, {"_id": 0}).to_list(200)
    counts: dict[str, int] = {}
    for d in devices:
        cid = d.get("contact_id")
        if cid:
            counts[cid] = counts.get(cid, 0) + 1
    for c in contacts:
        c.setdefault("notify_push", True)
        c["push_devices_count"] = counts.get(c["contact_id"], 0)
    return contacts


@api.post("/contacts")
async def add_contact(body: ContactIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    if not body.phone and not body.email:
        raise HTTPException(422, "Provide a phone number or email")
    doc = {"contact_id": uuid.uuid4().hex, "user_id": u["user_id"], "created_at": iso(now()), **body.model_dump()}
    await db.contacts.insert_one(dict(doc))
    doc["push_devices_count"] = 0
    return doc


@api.put("/contacts/{contact_id}")
async def edit_contact(contact_id: str, body: ContactIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    res = await db.contacts.update_one({"user_id": u["user_id"], "contact_id": contact_id}, {"$set": body.model_dump()})
    if not res.matched_count:
        raise HTTPException(404, "Contact not found")
    updated = await db.contacts.find_one({"contact_id": contact_id}, {"_id": 0})
    if updated:
        devices = await db.push_devices.find({"user_id": u["user_id"], "contact_id": contact_id, "active": True}, {"_id": 0}).to_list(50)
        updated["push_devices_count"] = len(devices)
    return updated


@api.delete("/contacts/{contact_id}")
async def delete_contact(contact_id: str, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    await db.contacts.delete_one({"user_id": u["user_id"], "contact_id": contact_id})
    linked = await db.push_devices.find({"user_id": u["user_id"], "contact_id": contact_id}, {"_id": 0}).to_list(50)
    for d in linked:
        await db.push_devices.delete_one({"token_id": d["token_id"]})
    return {"ok": True}


# ---------------- Emergency dispatch ----------------
def _summarize_counts(results: list[dict[str, Any]]) -> dict[str, int]:
    sent = sum(1 for r in results if r.get("status") in ("sent", "delivered", "call_initiated"))
    pending = sum(1 for r in results if r.get("status") in ("pending_device", "composer_opened", "dialer_opened"))
    failed = sum(1 for r in results if r.get("status") == "failed")
    return {"sent": sent, "pending": pending, "failed": failed}


async def run_dispatch(
    u: dict,
    message: str,
    include_vitals: bool,
    trigger: str = "manual",
    emergency_type: str = "Manual Emergency SOS",
    client_channels_handled: bool = False,
    client_platform: Optional[str] = None,
    reading_override: Optional[dict[str, Any]] = None,
) -> dict:
    contacts = await db.contacts.find({"user_id": u["user_id"]}, {"_id": 0}).to_list(200)
    if not contacts:
        raise HTTPException(400, "No emergency contacts or hospitals configured")

    st = device_status(u)
    cfg = _notif_cfg(u)
    ts_str = iso(now())
    dispatch_id = uuid.uuid4().hex

    smtp_ready = bool(cfg["smtp_host"] and cfg["smtp_username"] and cfg["smtp_password"])
    fcm_ready = False
    if cfg["fcm_service_account_json"]:
        try:
            parse_service_account(cfg["fcm_service_account_json"])
            fcm_ready = True
        except ValueError:
            fcm_ready = False

    all_push_devices = await db.push_devices.find({"user_id": u["user_id"], "active": True}, {"_id": 0}).to_list(200)
    patient_devices = [d for d in all_push_devices if d.get("role") == "patient" or not d.get("contact_id")]
    contact_devices_map: dict[str, list[dict[str, Any]]] = {}
    for d in all_push_devices:
        cid = d.get("contact_id")
        if cid:
            contact_devices_map.setdefault(cid, []).append(d)

    dev = reading_override
    vitals_line, vitals_src = "", "none"
    if include_vitals:
        if dev is None:
            dev = await _latest(u["user_id"], "device")
        if dev:
            vitals_src = "device"
            vitals_line = (
                f"Last wristband reading ({str(dev.get('timestamp', ts_str))[:19]}Z, prototype sensor - not clinically validated): "
                f"HR {dev.get('heart_rate')} bpm, Temp {dev.get('temperature')} C, SpO2 {dev.get('spo2')}%, Battery {dev.get('battery_voltage')} V."
            )
        else:
            vitals_line = "No real wristband readings available (device not connected)."

    base = f"VitalLink EMERGENCY ({emergency_type}) for {u.get('name')} (Patient ID {u['patient_id']})."
    if message:
        base += f" Message: {message}"
    full = f"{base} {vitals_line}".strip()
    html = (
        f"<h2>VitalLink Emergency Notification</h2>"
        f"<p><b>Alert type:</b> {emergency_type} ({trigger.upper()})<br>"
        f"<b>Timestamp:</b> {ts_str}</p>"
        f"<p><b>Patient:</b> {u.get('name')} &middot; ID {u['patient_id']}</p>"
        f"<p><b>Blood type:</b> {u.get('blood_type') or '-'} &middot; <b>Conditions:</b> {u.get('conditions') or '-'} "
        f"&middot; <b>Allergies:</b> {u.get('allergies') or '-'} &middot; <b>Medications:</b> {u.get('medications') or '-'}</p>"
        f"<p>{message or 'Emergency assistance requested via VitalLink.'}</p>"
        f"<p>{vitals_line}</p>"
        f"<p style='color:#70767D;font-size:12px'>VitalLink is a prototype wearable. Readings are not clinically validated "
        f"and do not constitute a medical diagnosis.</p>"
    )

    results: list[dict[str, Any]] = []
    tasks = []

    async def attempt_email(c: dict[str, Any]):
        to_addr = c["email"]
        if not smtp_ready:
            results.append(
                {
                    "channel": "email",
                    "contact_id": c["contact_id"],
                    "to": to_addr,
                    "name": c["name"],
                    "status": "failed",
                    "timestamp": iso(now()),
                    "error": "SMTP email is not configured in Alert setup (use free Gmail App Password or SMTP)",
                }
            )
            return
        try:
            res = await asyncio.to_thread(
                send_smtp_email,
                cfg["smtp_host"],
                cfg["smtp_port"],
                cfg["smtp_username"],
                cfg["smtp_password"],
                cfg["smtp_from_email"] or cfg["smtp_username"],
                to_addr,
                f"VitalLink EMERGENCY ({emergency_type}): {u.get('name')}",
                html,
                full,
            )
            results.append(
                {
                    "channel": "email",
                    "contact_id": c["contact_id"],
                    "to": to_addr,
                    "name": c["name"],
                    "status": "sent",
                    "ref": res["message_id"],
                    "detail": res["detail"],
                    "timestamp": iso(now()),
                }
            )
        except Exception as exc:
            logger.warning("dispatch email to %s failed: %s", c["name"], exc)
            results.append(
                {
                    "channel": "email",
                    "contact_id": c["contact_id"],
                    "to": to_addr,
                    "name": c["name"],
                    "status": "failed",
                    "timestamp": iso(now()),
                    "error": str(exc)[:200],
                }
            )

    fcm_data = {
        "type": "emergency_alert",
        "dispatch_id": dispatch_id,
        "trigger": trigger,
        "patient_name": u.get("name", ""),
        "patient_id": u["patient_id"],
        "emergency_type": emergency_type,
        "timestamp": ts_str,
        "heart_rate": dev.get("heart_rate") if dev else "",
        "temperature": dev.get("temperature") if dev else "",
        "spo2": dev.get("spo2") if dev else "",
        "battery_voltage": dev.get("battery_voltage") if dev else "",
        "message": message or full[:240],
        "auto_sms_on_critical": "1" if (trigger == "auto" and u.get("auto_sms_on_critical")) else "0",
    }

    async def attempt_push(target_name: str, contact_id: Optional[str], device_doc: dict[str, Any]):
        if not fcm_ready:
            results.append(
                {
                    "channel": "push",
                    "contact_id": contact_id,
                    "to": device_doc.get("device_name") or device_doc["token_id"],
                    "name": target_name,
                    "status": "failed",
                    "timestamp": iso(now()),
                    "error": "Firebase Service Account JSON is not configured in Alert setup",
                }
            )
            return
        try:
            res = await send_fcm_push(
                cfg["fcm_service_account_json"],
                device_doc["token"],
                f"VitalLink EMERGENCY: {u.get('name')}",
                f"{emergency_type} | {vitals_line or message or 'Immediate attention requested.'}",
                fcm_data,
            )
            results.append(
                {
                    "channel": "push",
                    "contact_id": contact_id,
                    "to": device_doc.get("device_name") or device_doc["token_id"],
                    "name": target_name,
                    "status": "sent",
                    "ref": res["message_id"],
                    "detail": f"FCM delivered to {device_doc.get('device_name')}",
                    "timestamp": iso(now()),
                }
            )
        except Exception as exc:
            if getattr(exc, "unregistered", False):
                await db.push_devices.update_one({"token_id": device_doc["token_id"]}, {"$set": {"active": False}})
            results.append(
                {
                    "channel": "push",
                    "contact_id": contact_id,
                    "to": device_doc.get("device_name") or device_doc["token_id"],
                    "name": target_name,
                    "status": "failed",
                    "timestamp": iso(now()),
                    "error": str(exc)[:200],
                }
            )

    has_android_patient_device = any(d.get("platform") == "android" for d in patient_devices)
    can_device_handle_sim = client_channels_handled or (trigger == "auto" and has_android_patient_device)

    for c in contacts:
        if c.get("phone") and c.get("notify_sms"):
            if can_device_handle_sim:
                results.append(
                    {
                        "channel": "sms",
                        "contact_id": c["contact_id"],
                        "to": c["phone"],
                        "name": c["name"],
                        "status": "pending_device",
                        "detail": "Queued for Android phone SIM SMS execution",
                        "timestamp": ts_str,
                    }
                )
            else:
                results.append(
                    {
                        "channel": "sms",
                        "contact_id": c["contact_id"],
                        "to": c["phone"],
                        "name": c["name"],
                        "status": "failed",
                        "timestamp": ts_str,
                        "error": f"Native SIM SMS unavailable on {client_platform or 'current host'} — open VitalLink on an Android phone with SIM",
                    }
                )

        if c.get("phone") and c.get("notify_call"):
            if can_device_handle_sim and client_channels_handled:
                results.append(
                    {
                        "channel": "call",
                        "contact_id": c["contact_id"],
                        "to": c["phone"],
                        "name": c["name"],
                        "status": "pending_device",
                        "detail": "Awaiting explicit user confirmation for native Android call",
                        "timestamp": ts_str,
                    }
                )
            else:
                results.append(
                    {
                        "channel": "call",
                        "contact_id": c["contact_id"],
                        "to": c["phone"],
                        "name": c["name"],
                        "status": "failed",
                        "timestamp": ts_str,
                        "error": "Native emergency calls require user confirmation on the Android app",
                    }
                )

        if c.get("email") and c.get("notify_email"):
            tasks.append(attempt_email(c))

        if c.get("notify_push", True):
            c_devs = contact_devices_map.get(c["contact_id"], [])
            if c_devs:
                for d in c_devs:
                    tasks.append(attempt_push(c["name"], c["contact_id"], d))
            elif fcm_ready:
                results.append(
                    {
                        "channel": "push",
                        "contact_id": c["contact_id"],
                        "to": c["name"],
                        "name": c["name"],
                        "status": "failed",
                        "timestamp": ts_str,
                        "error": "No device paired for this contact yet (use Pair Contact Device in Emergency)",
                    }
                )

    if cfg["notify_patient_push"] and patient_devices and trigger == "auto":
        for d in patient_devices:
            tasks.append(attempt_push(f"{u.get('name')} (Patient device)", None, d))

    if tasks:
        await asyncio.gather(*tasks)

    counts = _summarize_counts(results)
    doc = {
        "dispatch_id": dispatch_id,
        "user_id": u["user_id"],
        "timestamp": ts_str,
        "trigger": trigger,
        "emergency_type": emergency_type,
        "message": message,
        "vitals_source": vitals_src,
        "device_connected": st["connected"],
        "readings_snapshot": dev or None,
        "results": results,
        **counts,
    }
    await db.dispatches.insert_one(dict(doc))
    await ws_manager.broadcast(u["user_id"], {"type": "dispatch", "dispatch": doc})
    return doc


@api.post("/emergency/dispatch")
async def dispatch(body: DispatchIn, authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    recent = await db.dispatches.find_one(
        {"user_id": u["user_id"], "trigger": "manual", "timestamp": {"$gte": iso(now() - timedelta(seconds=10))}}
    )
    if recent:
        raise HTTPException(429, "An alert was just sent. Please wait a few seconds.")
    return await run_dispatch(
        u,
        body.message.strip(),
        body.include_vitals,
        trigger="manual",
        emergency_type="Manual Emergency SOS",
        client_channels_handled=body.client_channels_handled,
        client_platform=body.client_platform,
    )


@api.post("/emergency/dispatch/{dispatch_id}/client-results")
async def report_client_dispatch_results(
    dispatch_id: str,
    body: ClientDispatchResultsIn,
    authorization: Optional[str] = Header(None),
):
    u = await current_user(authorization)
    doc = await db.dispatches.find_one({"user_id": u["user_id"], "dispatch_id": dispatch_id}, {"_id": 0})
    if not doc:
        raise HTTPException(404, "Dispatch not found")

    results: list[dict[str, Any]] = list(doc.get("results") or [])
    for incoming in body.results:
        item = incoming.model_dump()
        item["timestamp"] = item.get("timestamp") or iso(now())
        matched = False
        for idx, existing in enumerate(results):
            same_channel = existing.get("channel") == item["channel"]
            same_target = (
                (item.get("contact_id") and existing.get("contact_id") == item.get("contact_id"))
                or (existing.get("to") == item.get("to") and existing.get("name") == item.get("name"))
            )
            if same_channel and same_target:
                results[idx] = {**existing, **{k: v for k, v in item.items() if v is not None}}
                matched = True
                break
        if not matched:
            results.append(item)

    counts = _summarize_counts(results)
    await db.dispatches.update_one(
        {"user_id": u["user_id"], "dispatch_id": dispatch_id},
        {"$set": {"results": results, **counts}},
    )
    updated = {**doc, "results": results, **counts}
    await ws_manager.broadcast(u["user_id"], {"type": "dispatch", "dispatch": updated})
    return updated


@api.post("/emergency/sync-offline")
async def sync_offline_incidents(body: OfflineIncidentSyncIn, authorization: Optional[str] = Header(None)):
    """Syncs offline local alerts/SMS/call incidents created when internet was unavailable."""
    u = await current_user(authorization)
    if body.redispatch_online_channels:
        disp = await run_dispatch(
            u,
            body.message.strip(),
            True,
            trigger=body.trigger,
            emergency_type="Offline Incident Replay",
            client_channels_handled=True,
            client_platform="android",
            reading_override=body.reading,
        )
        if body.results:
            return await report_client_dispatch_results(
                disp["dispatch_id"], ClientDispatchResultsIn(results=body.results), authorization
            )
        return disp

    results = [{**r.model_dump(), "timestamp": r.timestamp or body.timestamp} for r in body.results]
    counts = _summarize_counts(results)
    doc = {
        "dispatch_id": uuid.uuid4().hex,
        "user_id": u["user_id"],
        "timestamp": body.timestamp,
        "synced_at": iso(now()),
        "trigger": body.trigger,
        "emergency_type": "Offline Local Emergency",
        "message": body.message,
        "vitals_source": "device" if body.reading else "none",
        "device_connected": bool(body.reading),
        "readings_snapshot": body.reading,
        "results": results,
        **counts,
    }
    await db.dispatches.insert_one(dict(doc))
    return doc


@api.get("/emergency/log")
async def dispatch_log(authorization: Optional[str] = Header(None)):
    u = await current_user(authorization)
    return await db.dispatches.find({"user_id": u["user_id"]}, {"_id": 0}).sort("timestamp", -1).limit(50).to_list(50)


app.include_router(api)
app.add_middleware(CORSMiddleware, allow_credentials=True, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.on_event("startup")
async def start_index_build():
    app.state.index_task = asyncio.create_task(ensure_indexes())


@app.on_event("shutdown")
async def shutdown_db_client():
    app.state.index_task.cancel()
    with suppress(asyncio.CancelledError):
        await app.state.index_task
    client.close()
