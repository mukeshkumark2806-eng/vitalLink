import os
import sys
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    worker = os.environ.get("PYTEST_XDIST_WORKER", "gw0")
    data_dir = tmp_path_factory.mktemp(f"vitallink_{worker}")
    os.environ["VITALLINK_DATA_DIR"] = str(data_dir)
    os.environ["MONGO_URL"] = "local://test.db"
    os.environ["DB_NAME"] = "vitallink_test"
    os.environ["JWT_SECRET"] = "test-secret-key-for-vitallink-pytest"
    os.environ["VITALLINK_DB_PATH"] = str(data_dir / "test.db")

    import importlib
    import server

    importlib.reload(server)
    with TestClient(server.app) as c:
        yield c


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class TestAuthAndProfile:
    def test_health_and_api_root(self, client: TestClient):
        assert client.get("/health").json()["status"] == "ok"
        assert client.get("/api/").json()["status"] == "ok"

    def test_register_login_me_and_profile(self, client: TestClient):
        email = f"user_{uuid.uuid4().hex[:8]}@example.com"
        r = client.post(
            "/api/auth/register",
            json={"email": email, "password": "Password123", "name": "Alex Morgan"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["token"]
        assert body["user"]["email"] == email
        assert body["user"]["patient_id"].startswith("VL-")
        token = body["token"]

        dup = client.post(
            "/api/auth/register",
            json={"email": email, "password": "Password123", "name": "Alex Morgan"},
        )
        assert dup.status_code == 409

        bad_login = client.post(
            "/api/auth/login",
            json={"email": email, "password": "WrongPassword"},
        )
        assert bad_login.status_code == 401

        login = client.post(
            "/api/auth/login",
            json={"email": email, "password": "Password123"},
        )
        assert login.status_code == 200

        me = client.get("/api/auth/me", headers=_auth_headers(token))
        assert me.status_code == 200
        assert me.json()["name"] == "Alex Morgan"

        prof = client.put(
            "/api/profile",
            headers=_auth_headers(token),
            json={"blood_type": "O+", "allergies": "Penicillin"},
        )
        assert prof.status_code == 200
        assert prof.json()["blood_type"] == "O+"
        assert prof.json()["allergies"] == "Penicillin"

        bad_thresh = client.put(
            "/api/settings/thresholds",
            headers=_auth_headers(token),
            json={
                "hr_min": 140,
                "hr_max": 120,
                "temp_min": 35.5,
                "temp_max": 38.0,
                "spo2_min": 92,
                "battery_min_v": 3.4,
            },
        )
        assert bad_thresh.status_code == 422

        good_thresh = client.put(
            "/api/settings/thresholds",
            headers=_auth_headers(token),
            json={
                "hr_min": 55,
                "hr_max": 125,
                "temp_min": 35.5,
                "temp_max": 38.0,
                "spo2_min": 92,
                "battery_min_v": 3.4,
            },
        )
        assert good_thresh.status_code == 200
        assert good_thresh.json()["thresholds"]["hr_max"] == 125


class TestVitalsContactsDispatch:
    def test_device_ingest_alerts_contacts_and_dispatch(self, client: TestClient):
        email = f"vitals_{uuid.uuid4().hex[:8]}@example.com"
        reg = client.post(
            "/api/auth/register",
            json={"email": email, "password": "Password123", "name": "Sam Taylor"},
        )
        assert reg.status_code == 200
        token = reg.json()["token"]
        headers = _auth_headers(token)

        dev = client.get("/api/device", headers=headers)
        assert dev.status_code == 200
        dev_key = dev.json()["device_key"]
        assert dev.json()["connected"] is False

        demo_tick = client.post("/api/demo/tick", headers=headers)
        assert demo_tick.status_code == 200
        assert demo_tick.json()["source"] == "demo"

        assert client.post("/api/ingest", json={"heart_rate": 72}).status_code == 401
        assert client.post("/api/ingest", headers={"X-Device-Key": "bad"}, json={"heart_rate": 72}).status_code == 401

        ing = client.post(
            "/api/ingest",
            headers={"X-Device-Key": dev_key},
            json={
                "heart_rate": 152,
                "temperature": 38.6,
                "spo2": 89,
                "battery_voltage": 3.3,
                "firmware": "vl-esp32-0.2",
            },
        )
        assert ing.status_code == 200
        assert set(ing.json()["flags"]) == {"heart_rate", "temperature", "spo2", "battery"}

        latest = client.get("/api/readings/latest", headers=headers)
        assert latest.status_code == 200
        assert latest.json()["mode"] == "live"
        assert latest.json()["device"]["connected"] is True
        assert latest.json()["latest_device"]["heart_rate"] == 152

        flagged = client.get("/api/readings?range=1h&source=device&flagged=true", headers=headers)
        assert flagged.status_code == 200
        assert len(flagged.json()) == 1

        alerts = client.get("/api/alerts", headers=headers)
        assert alerts.status_code == 200
        assert len(alerts.json()) >= 4
        alert_id = alerts.json()[0]["alert_id"]
        assert client.post(f"/api/alerts/{alert_id}/ack", headers=headers).status_code == 200

        assert client.post("/api/emergency/dispatch", headers=headers, json={"message": "Help"}).status_code == 400

        bad_contact = client.post("/api/contacts", headers=headers, json={"kind": "person", "name": "No Channel"})
        assert bad_contact.status_code == 422

        c_res = client.post(
            "/api/contacts",
            headers=headers,
            json={
                "kind": "person",
                "name": "Jordan Lee",
                "relation": "Spouse",
                "phone": "+14155550123",
                "notify_sms": True,
                "notify_call": False,
                "notify_email": False,
            },
        )
        assert c_res.status_code == 200
        cid = c_res.json()["contact_id"]

        listed = client.get("/api/contacts", headers=headers)
        assert listed.status_code == 200
        assert len(listed.json()) == 1

        disp = client.post(
            "/api/emergency/dispatch",
            headers=headers,
            json={"message": "Need help", "include_vitals": True},
        )
        assert disp.status_code == 200
        d_body = disp.json()
        assert d_body["vitals_source"] == "device"
        assert "simulated" not in d_body
        assert d_body["failed"] == 1
        assert d_body["results"][0]["status"] == "failed"

        notif_get = client.get("/api/settings/notifications", headers=headers)
        assert notif_get.status_code == 200
        assert notif_get.json()["smtp_configured"] is False
        assert notif_get.json()["fcm_configured"] is False

        notif_put = client.put(
            "/api/settings/notifications",
            headers=headers,
            json={"smtp_host": "smtp.gmail.com", "smtp_port": 587, "notify_patient_push": False},
        )
        assert notif_put.status_code == 200
        assert notif_put.json()["smtp_host"] == "smtp.gmail.com"
        assert notif_put.json()["notify_patient_push"] is False

        log = client.get("/api/emergency/log", headers=headers)
        assert log.status_code == 200
        assert len(log.json()) == 1

        assert client.delete(f"/api/contacts/{cid}", headers=headers).status_code == 200
        assert client.get("/api/contacts", headers=headers).json() == []

    def test_bluetooth_sync_and_batch_backfill(self, client: TestClient):
        email = f"ble_{uuid.uuid4().hex[:8]}@example.com"
        reg = client.post(
            "/api/auth/register",
            json={"email": email, "password": "Password123", "name": "BLE Patient"},
        )
        assert reg.status_code == 200
        headers = _auth_headers(reg.json()["token"])

        # Requires JWT auth
        assert client.post("/api/readings/bluetooth", json={"heart_rate": 75}).status_code == 401
        # Rejects empty sensor payloads
        assert client.post("/api/readings/bluetooth", headers=headers, json={"ble_device_name": "VitalLink-ESP32"}).status_code == 422

        # Sync live BLE reading with threshold breach
        sync_res = client.post(
            "/api/readings/bluetooth",
            headers=headers,
            json={
                "heart_rate": 144,
                "temperature": 38.4,
                "spo2": 90,
                "battery_voltage": 3.85,
                "firmware": "vl-esp32-ble-1.0",
                "ble_device_name": "VitalLink-Band",
                "ble_device_id": "AA:BB:CC:11:22:33",
                "rssi": -58,
            },
        )
        assert sync_res.status_code == 200
        body = sync_res.json()
        assert body["ok"] is True
        assert body["reading"]["transport"] == "bluetooth"
        assert body["reading"]["ble_device_name"] == "VitalLink-Band"
        assert set(body["flags"]) == {"heart_rate", "temperature", "spo2"}
        assert body["device"]["connected"] is True
        assert body["device"]["transport"] == "bluetooth"
        assert body["device"]["ble_device_name"] == "VitalLink-Band"
        assert body["device"]["bluetooth_sync_path"] == "/api/readings/bluetooth"

        alerts_before_batch = client.get("/api/alerts", headers=headers).json()
        assert len(alerts_before_batch) == 3

        # Batch backfill preserves timestamps and does not flood alerts
        batch_res = client.post(
            "/api/readings/bluetooth/batch",
            headers=headers,
            json={
                "readings": [
                    {
                        "heart_rate": 150,
                        "temperature": 37.2,
                        "spo2": 97,
                        "battery_voltage": 3.82,
                        "ble_device_name": "VitalLink-Band",
                        "recorded_at": "2026-11-29T08:00:00Z",
                    },
                    {
                        "heart_rate": 76,
                        "temperature": 36.8,
                        "spo2": 99,
                        "battery_voltage": 3.81,
                        "ble_device_name": "VitalLink-Band",
                        "recorded_at": "2026-11-29T08:05:00Z",
                    },
                ]
            },
        )
        assert batch_res.status_code == 200
        assert batch_res.json()["synced"] == 2
        assert len(client.get("/api/alerts", headers=headers).json()) == 3

        readings = client.get("/api/readings?range=24h&source=device", headers=headers).json()
        assert len(readings) == 3
