"""Lightweight persistent SQLite-backed async Motor-compatible store for local/desktop runs."""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional


def _encode(obj: Any) -> Any:
    if isinstance(obj, datetime):
        dt = obj if obj.tzinfo else obj.replace(tzinfo=timezone.utc)
        return {"__vitallink_dt__": dt.isoformat()}
    if isinstance(obj, dict):
        return {k: _encode(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_encode(v) for v in obj]
    return obj


def _decode(obj: Any) -> Any:
    if isinstance(obj, dict):
        if set(obj.keys()) == {"__vitallink_dt__"}:
            return datetime.fromisoformat(obj["__vitallink_dt__"])
        return {k: _decode(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_decode(v) for v in obj]
    return obj


def _resolve_path(doc: dict[str, Any], dotted_key: str) -> tuple[bool, Any]:
    cur: Any = doc
    for part in dotted_key.split("."):
        if isinstance(cur, dict):
            if part not in cur:
                return False, None
            cur = cur[part]
        elif isinstance(cur, list):
            if not part.isdigit():
                return False, None
            idx = int(part)
            if idx < 0 or idx >= len(cur):
                return False, None
            cur = cur[idx]
        else:
            return False, None
    return True, cur


def _matches(doc: dict[str, Any], filt: Optional[dict[str, Any]]) -> bool:
    if not filt:
        return True
    for key, expected in filt.items():
        if key == "$and":
            if not all(_matches(doc, sub) for sub in expected):
                return False
            continue
        if key == "$or":
            if not any(_matches(doc, sub) for sub in expected):
                return False
            continue
        found, actual = _resolve_path(doc, key)
        if isinstance(expected, dict) and any(k.startswith("$") for k in expected):
            for op, target in expected.items():
                if op == "$exists":
                    if bool(target) != found:
                        return False
                elif op == "$gte":
                    if not found or actual is None or actual < target:
                        return False
                elif op == "$gt":
                    if not found or actual is None or actual <= target:
                        return False
                elif op == "$lte":
                    if not found or actual is None or actual > target:
                        return False
                elif op == "$lt":
                    if not found or actual is None or actual >= target:
                        return False
                elif op == "$ne":
                    if found and actual == target:
                        return False
                elif op == "$in":
                    if not found or actual not in target:
                        return False
                else:
                    raise ValueError(f"Unsupported query operator: {op}")
        else:
            if not found or actual != expected:
                return False
    return True


def _apply_projection(doc: dict[str, Any], projection: Optional[dict[str, int]]) -> dict[str, Any]:
    out = dict(doc)
    if projection and projection.get("_id") == 0:
        out.pop("_id", None)
    return out


class UpdateResult:
    def __init__(self, matched_count: int, modified_count: int) -> None:
        self.matched_count = matched_count
        self.modified_count = modified_count


class LocalCursor:
    def __init__(self, col: "LocalCollection", filt: dict[str, Any], projection: Optional[dict[str, int]]) -> None:
        self._col = col
        self._filt = filt
        self._projection = projection
        self._sorts: list[tuple[str, int]] = []
        self._limit: Optional[int] = None

    def sort(self, key_or_list: Any, direction: int = 1) -> "LocalCursor":
        if isinstance(key_or_list, list):
            self._sorts.extend((k, d) for k, d in key_or_list)
        else:
            self._sorts.append((key_or_list, direction))
        return self

    def limit(self, count: int) -> "LocalCursor":
        self._limit = count
        return self

    async def to_list(self, length: Optional[int] = None) -> list[dict[str, Any]]:
        docs = self._col._query_sync(self._filt, self._projection, self._sorts)
        cap = self._limit if self._limit is not None else length
        if cap is not None:
            docs = docs[:cap]
        return docs


class LocalCollection:
    def __init__(self, db: "LocalDatabase", name: str) -> None:
        self._db = db
        self.name = name

    def _query_sync(
        self,
        filt: Optional[dict[str, Any]],
        projection: Optional[dict[str, int]],
        sorts: list[tuple[str, int]],
    ) -> list[dict[str, Any]]:
        with self._db._lock:
            rows = self._db._conn.execute(
                "SELECT doc_id, doc_json FROM documents WHERE collection = ?",
                (self.name,),
            ).fetchall()
        docs: list[dict[str, Any]] = []
        for row_id, raw in rows:
            doc = _decode(json.loads(raw))
            if _matches(doc, filt):
                doc.setdefault("_id", row_id)
                docs.append(_apply_projection(doc, projection))
        for field, direction in reversed(sorts):
            docs.sort(key=lambda d: (d.get(field) is None, d.get(field) or ""), reverse=(direction < 0))
        return docs

    async def create_indexes(self, models: list[Any]) -> None:
        return None

    async def find_one(
        self,
        filt: Optional[dict[str, Any]] = None,
        projection: Optional[dict[str, int]] = None,
        sort: Optional[list[tuple[str, int]]] = None,
    ) -> Optional[dict[str, Any]]:
        docs = self._query_sync(filt, projection, sort or [])
        return docs[0] if docs else None

    def find(
        self,
        filt: Optional[dict[str, Any]] = None,
        projection: Optional[dict[str, int]] = None,
    ) -> LocalCursor:
        return LocalCursor(self, filt or {}, projection)

    async def insert_one(self, doc: dict[str, Any]) -> None:
        clean = dict(doc)
        doc_id = str(clean.pop("_id", None) or uuid.uuid4().hex)
        payload = json.dumps(_encode(clean))
        with self._db._lock:
            self._db._conn.execute(
                "INSERT INTO documents (collection, doc_id, doc_json) VALUES (?, ?, ?)",
                (self.name, doc_id, payload),
            )
            self._db._conn.commit()

    async def update_one(
        self,
        filt: dict[str, Any],
        update: dict[str, Any],
        upsert: bool = False,
    ) -> UpdateResult:
        set_fields = update.get("$set", {})
        with self._db._lock:
            rows = self._db._conn.execute(
                "SELECT doc_id, doc_json FROM documents WHERE collection = ?",
                (self.name,),
            ).fetchall()
            for doc_id, raw in rows:
                doc = _decode(json.loads(raw))
                if _matches(doc, filt):
                    doc.update(set_fields)
                    self._db._conn.execute(
                        "UPDATE documents SET doc_json = ? WHERE collection = ? AND doc_id = ?",
                        (json.dumps(_encode(doc)), self.name, doc_id),
                    )
                    self._db._conn.commit()
                    return UpdateResult(matched_count=1, modified_count=1)
            if upsert:
                doc = {k: v for k, v in filt.items() if not str(k).startswith("$")}
                doc.update(set_fields)
                doc_id = uuid.uuid4().hex
                self._db._conn.execute(
                    "INSERT INTO documents (collection, doc_id, doc_json) VALUES (?, ?, ?)",
                    (self.name, doc_id, json.dumps(_encode(doc))),
                )
                self._db._conn.commit()
                return UpdateResult(matched_count=0, modified_count=1)
        return UpdateResult(matched_count=0, modified_count=0)

    async def delete_one(self, filt: dict[str, Any]) -> None:
        with self._db._lock:
            rows = self._db._conn.execute(
                "SELECT doc_id, doc_json FROM documents WHERE collection = ?",
                (self.name,),
            ).fetchall()
            for doc_id, raw in rows:
                doc = _decode(json.loads(raw))
                if _matches(doc, filt):
                    self._db._conn.execute(
                        "DELETE FROM documents WHERE collection = ? AND doc_id = ?",
                        (self.name, doc_id),
                    )
                    self._db._conn.commit()
                    return


class LocalDatabase:
    def __init__(self, db_path: Path) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS documents (
                collection TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                doc_json TEXT NOT NULL,
                PRIMARY KEY (collection, doc_id)
            )
            """
        )
        self._conn.commit()
        self._collections: dict[str, LocalCollection] = {}

    def __getitem__(self, name: str) -> LocalCollection:
        if name not in self._collections:
            self._collections[name] = LocalCollection(self, name)
        return self._collections[name]

    def __getattr__(self, name: str) -> LocalCollection:
        if name.startswith("_"):
            raise AttributeError(name)
        return self[name]

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class LocalAsyncClient:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._dbs: dict[str, LocalDatabase] = {}

    def __getitem__(self, name: str) -> LocalDatabase:
        if name not in self._dbs:
            self._dbs[name] = LocalDatabase(self._db_path)
        return self._dbs[name]

    def close(self) -> None:
        for db in self._dbs.values():
            db.close()
