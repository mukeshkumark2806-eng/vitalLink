import json
import os
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _make_fake_service_account_json() -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    return json.dumps(
        {
            "type": "service_account",
            "project_id": "vitallink-free-test",
            "private_key_id": "test-key-id-1",
            "private_key": pem,
            "client_email": "firebase-adminsdk@vitallink-free-test.iam.gserviceaccount.com",
            "client_id": "1234567890",
            "auth_uri": "https://accounts.google.com/o/oauth2/auth",
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    )


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    worker = os.environ.get("PYTEST_XDIST_WORKER", "gw0")
    data_dir = tmp_path_factory.mktemp(f"vitallink_notif_{worker}")
    os.environ["VITALLINK_DATA_DIR"] = str(data_dir)
    os.environ["MONGO_URL"] = "local://test_notif.db"
    os.environ["DB_NAME"] = "vitallink_notif_test"
    os.environ["JWT_SECRET"] = "test-secret-key-for-vitallink-notif-pytest"
    os.environ["VITALLINK_DB_PATH"] = str(data_dir / "test_notif.db")

    import importlib
    import server

    importlib.reload(server)
    with TestClient(server.app) as c:
        yield c


def _register_user(client: TestClient, name="Mukesh Patient"):
    email = f"notif_{uuid.uuid4().hex[:8]}@example.com"
    r = client.post("/api/auth/register", json={"email": email, "password": "Password123", "name": name})
    assert r.status_code == 200
    body = r.json()
    return body["token"], body["user"], {"Authorization": f"Bearer {body['token']}"}


class TestRealTimeAndChannels:
    def test_realtime_websocket_and_cooldown_dedup(self, client: TestClient):
        token, user, headers = _register_user(client)
        dev_key = client.get("/api/device", headers=headers).json()["device_key"]

        # Configure cooldowns and enable auto_notify
        upd = client.put(
            "/api/settings",
            headers=headers,
            json={"auto_notify": True, "alert_cooldown_seconds": 120, "dispatch_cooldown_seconds": 180},
        )
        assert upd.status_code == 200
        assert upd.json()["alert_cooldown_seconds"] == 120
        assert upd.json()["dispatch_cooldown_seconds"] == 180

        # Add contact so auto-dispatch creates a dispatch record
        c_res = client.post(
            "/api/contacts",
            headers=headers,
            json={"kind": "person", "name": "Appolo", "phone": "+919876543210", "notify_sms": True, "notify_call": False, "notify_email": False},
        )
        assert c_res.status_code == 200

        with client.websocket_connect(f"/api/ws/vitals?token={token}") as ws:
            hello = ws.receive_json()
            assert hello["type"] == "connected"

            # First critical ESP32 ingest -> broadcasts reading + auto-dispatch over WebSocket
            ing1 = client.post(
                "/api/ingest",
                headers={"X-Device-Key": dev_key},
                json={"heart_rate": 158, "temperature": 37.0, "spo2": 88, "battery_voltage": 3.9},
            )
            assert ing1.status_code == 200
            ev1 = ws.receive_json()
            assert ev1["type"] == "reading"
            assert ev1["reading"]["heart_rate"] == 158
            assert len(ev1["alerts"]) == 2  # heart_rate + spo2

            # Auto-dispatch executes asynchronously and broadcasts a dispatch event
            ev_disp = ws.receive_json()
            assert ev_disp["type"] == "dispatch"
            assert ev_disp["dispatch"]["trigger"] == "auto"

            # Second critical ESP32 ingest within cooldown -> must NOT create duplicate alerts or dispatches
            ing2 = client.post(
                "/api/ingest",
                headers={"X-Device-Key": dev_key},
                json={"heart_rate": 162, "temperature": 37.0, "spo2": 87, "battery_voltage": 3.9},
            )
            assert ing2.status_code == 200
            ev2 = ws.receive_json()
            assert ev2["type"] == "reading"
            assert ev2["alerts"] == []

        alerts = client.get("/api/alerts", headers=headers).json()
        assert len(alerts) == 2

        # Only ONE auto-dispatch should exist due to dispatch_cooldown_seconds & combined metrics
        logs = client.get("/api/emergency/log", headers=headers).json()
        auto_logs = [d for d in logs if d["trigger"] == "auto"]
        assert len(auto_logs) == 1
        assert "simulated" not in auto_logs[0]

    def test_demo_mode_never_triggers_real_dispatch(self, client: TestClient):
        _, _, headers = _register_user(client)
        client.put("/api/settings", headers=headers, json={"demo_mode": True, "auto_notify": True})
        client.post(
            "/api/contacts",
            headers=headers,
            json={"kind": "person", "name": "Caregiver", "email": "care@example.com", "notify_email": True},
        )
        for _ in range(3):
            res = client.post("/api/demo/tick", headers=headers)
            assert res.status_code == 200
            assert res.json()["source"] == "demo"
        assert client.get("/api/emergency/log", headers=headers).json() == []

    def test_fcm_push_registration_pairing_and_delivery(self, client: TestClient, monkeypatch):
        _, _, headers = _register_user(client)

        # Reject invalid service account JSON
        bad_sa = client.put("/api/settings/notifications", headers=headers, json={"fcm_service_account_json": "{not-valid}"})
        assert bad_sa.status_code == 422

        # Save valid service account JSON
        sa_json = _make_fake_service_account_json()
        good_sa = client.put("/api/settings/notifications", headers=headers, json={"fcm_service_account_json": sa_json})
        assert good_sa.status_code == 200
        assert good_sa.json()["fcm_configured"] is True
        assert good_sa.json()["fcm_project_id"] == "vitallink-free-test"
        assert "private_key" not in json.dumps(good_sa.json())

        # Create contact & generate pairing code for contact device
        contact = client.post(
            "/api/contacts",
            headers=headers,
            json={"kind": "person", "name": "Mukesh raj", "phone": "+919876543211", "notify_sms": False, "notify_call": False, "notify_email": False, "notify_push": True},
        ).json()
        pair_code = client.post(f"/api/contacts/{contact['contact_id']}/pairing-code", headers=headers).json()
        assert pair_code["code"].startswith("VL-")

        # Contact phone pairs without patient auth using pairing code
        paired = client.post(
            "/api/push/pair",
            json={"pairing_code": pair_code["code"], "token": "fcm_contact_token_1234567890", "platform": "android", "device_name": "Mukesh Pixel"},
        )
        assert paired.status_code == 200
        assert paired.json()["contact_name"] == "Mukesh raj"

        # Register patient device too
        pdev = client.post(
            "/api/devices/push-token",
            headers=headers,
            json={"token": "fcm_patient_token_1234567890", "platform": "android", "device_name": "Patient Phone", "role": "patient"},
        )
        assert pdev.status_code == 200

        devices = client.get("/api/devices/push-tokens", headers=headers).json()
        assert len(devices) == 2

        # Verify FCM HTTP v1 payload & honest delivery handling (without fake simulated responses)
        captured_calls = []
        import notifications_service

        async def fake_get_token(info):
            return info["project_id"], "fake-oauth2-bearer"

        class FakeResponse:
            def __init__(self, status_code, payload):
                self.status_code = status_code
                self._payload = payload
                self.text = json.dumps(payload)

            def json(self):
                return self._payload

        class FakeAsyncClient:
            def __init__(self, *a, **kw):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            async def post(self, url, headers=None, json=None):
                captured_calls.append({"url": url, "headers": headers, "json": json})
                token = json["message"]["token"]
                if "unregistered" in token:
                    return FakeResponse(404, {"error": {"status": "NOT_FOUND", "message": "Requested entity was not found.", "details": [{"errorCode": "UNREGISTERED"}]}})
                return FakeResponse(200, {"name": "projects/vitallink-free-test/messages/msg_001"})

        monkeypatch.setattr(notifications_service, "_get_fcm_access_token", fake_get_token)
        monkeypatch.setattr(notifications_service.httpx, "AsyncClient", FakeAsyncClient)

        test_push = client.post("/api/settings/notifications/test-fcm", headers=headers, json={"token": "fcm_contact_token_1234567890"})
        assert test_push.status_code == 200
        assert test_push.json()["message_id"] == "projects/vitallink-free-test/messages/msg_001"

        # Trigger dispatch & verify FCM push includes patient name, emergency type, timestamp, readings
        disp = client.post("/api/emergency/dispatch", headers=headers, json={"message": "Fall detected", "include_vitals": True})
        assert disp.status_code == 200
        d_body = disp.json()
        assert d_body["sent"] == 1
        assert d_body["failed"] == 0
        assert d_body["results"][0]["channel"] == "push"
        assert d_body["results"][0]["status"] == "sent"
        last_fcm = captured_calls[-1]["json"]["message"]
        assert last_fcm["android"]["priority"] == "HIGH"
        assert "patient_name" in last_fcm["data"]
        assert "emergency_type" in last_fcm["data"]
        assert "timestamp" in last_fcm["data"]

    def test_free_smtp_hospital_email_and_refused_recipient(self, client: TestClient, monkeypatch):
        _, _, headers = _register_user(client)
        client.put(
            "/api/settings/notifications",
            headers=headers,
            json={
                "smtp_host": "smtp.gmail.com",
                "smtp_port": 587,
                "smtp_username": "alerts@gmail.com",
                "smtp_password": "app-password-16ch",
                "smtp_from_email": "alerts@gmail.com",
            },
        )
        client.post(
            "/api/contacts",
            headers=headers,
            json={"kind": "hospital", "name": "Appolo Hospital", "email": "er@appolo.org", "notify_sms": False, "notify_call": False, "notify_email": True, "notify_push": False},
        )

        import notifications_service

        class FakeSMTP:
            refused_map = {}

            def __init__(self, host, port, timeout=15):
                self.host = host
                self.port = port

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def ehlo(self):
                return (250, b"OK")

            def starttls(self, context=None):
                return (220, b"Ready")

            def login(self, user, pwd):
                assert user == "alerts@gmail.com"
                return (235, b"Accepted")

            def send_message(self, msg):
                return dict(FakeSMTP.refused_map)

        monkeypatch.setattr(notifications_service.smtplib, "SMTP", FakeSMTP)

        # Verify test-email endpoint confirms delivery
        test_res = client.post("/api/settings/notifications/test-email", headers=headers, json={"to_email": "er@appolo.org"})
        assert test_res.status_code == 200
        assert test_res.json()["ok"] is True
        assert test_res.json()["message_id"].startswith("<")

        # Verify dispatch confirms hospital email sent
        disp_ok = client.post("/api/emergency/dispatch", headers=headers, json={"message": "Chest pain", "include_vitals": False})
        assert disp_ok.status_code == 200
        assert disp_ok.json()["sent"] == 1
        assert disp_ok.json()["failed"] == 0
        assert disp_ok.json()["results"][0]["status"] == "sent"

        # Verify refused recipient is NEVER falsely reported as sent
        FakeSMTP.refused_map = {"er@appolo.org": (550, b"5.1.1 User unknown")}
        test_fail = client.post("/api/settings/notifications/test-email", headers=headers, json={"to_email": "er@appolo.org"})
        assert test_fail.status_code == 502
        assert "refused" in test_fail.json()["detail"].lower()

    def test_android_sms_call_client_results_and_offline_sync(self, client: TestClient):
        _, _, headers = _register_user(client)
        c = client.post(
            "/api/contacts",
            headers=headers,
            json={"kind": "person", "name": "Appolo Contact", "phone": "+919876543210", "notify_sms": True, "notify_call": True, "notify_email": False, "notify_push": False},
        ).json()

        # Dispatch from Android client (client_channels_handled=True)
        disp = client.post(
            "/api/emergency/dispatch",
            headers=headers,
            json={"message": "Need ambulance", "include_vitals": False, "client_channels_handled": True, "client_platform": "android"},
        )
        assert disp.status_code == 200
        d = disp.json()
        assert d["pending"] == 2
        assert d["sent"] == 0

        # Android reports carrier SIM SMS delivered and call initiated
        upd = client.post(
            f"/api/emergency/dispatch/{d['dispatch_id']}/client-results",
            headers=headers,
            json={
                "results": [
                    {"channel": "sms", "contact_id": c["contact_id"], "name": "Appolo Contact", "to": "+919876543210", "status": "delivered", "ref": "trk-1", "detail": "Carrier confirmed delivered"},
                    {"channel": "call", "contact_id": c["contact_id"], "name": "Appolo Contact", "to": "+919876543210", "status": "call_initiated", "detail": "Android ACTION_CALL started"},
                ]
            },
        )
        assert upd.status_code == 200
        assert upd.json()["sent"] == 2
        assert upd.json()["pending"] == 0

        # Offline incident sync preserves original timestamp & offline local/SMS delivery results
        sync_res = client.post(
            "/api/emergency/sync-offline",
            headers=headers,
            json={
                "timestamp": "2026-11-26T18:00:00+00:00",
                "trigger": "auto",
                "message": "Offline HR 165 bpm",
                "reading": {"heart_rate": 165, "temperature": 36.8, "spo2": 90},
                "results": [
                    {"channel": "local_notification", "name": "Patient", "to": "android", "status": "delivered", "detail": "Offline local alert shown"},
                    {"channel": "sms", "contact_id": c["contact_id"], "name": "Appolo Contact", "to": "+919876543210", "status": "sent", "detail": "Carrier SIM SMS sent offline"},
                ],
                "redispatch_online_channels": False,
            },
        )
        assert sync_res.status_code == 200
        assert sync_res.json()["sent"] == 2
        assert sync_res.json()["emergency_type"] == "Offline Local Emergency"
