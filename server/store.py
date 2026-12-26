"""SQLite-backed state store and upload storage for ITavern.

The first complete build uses the existing UI state model as its document
format while giving the project real durable persistence, import raw-file
storage, and timestamped backups. All writes are transactional.
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("LIN_TAVERN_DATA_DIR") or (BASE_DIR / "data"))
DB_PATH = DATA_DIR / "lin-tavern.db"
UPLOADS_DIR = DATA_DIR / "uploads"
BACKUPS_DIR = DATA_DIR / "backups"
SEED_FILE = Path(__file__).resolve().parent / "seed_state.json"


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


class Store:
    def __init__(self, data_dir: Path | str | None = None):
        self.data_dir = Path(data_dir) if data_dir else DATA_DIR
        self.db_path = self.data_dir / "lin-tavern.db"
        self.uploads_dir = self.data_dir / "uploads"
        self.backups_dir = self.data_dir / "backups"
        self._write_lock = threading.RLock()

    # ----- init -----------------------------------------------------------------------
    def init(self):
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.data_dir, 0o700)
            os.chmod(self.uploads_dir, 0o700)
            os.chmod(self.backups_dir, 0o700)
        except OSError:
            pass
        with self._conn() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS app_state ("
                " id INTEGER PRIMARY KEY CHECK (id = 1),"
                " state_json TEXT NOT NULL,"
                " revision INTEGER NOT NULL DEFAULT 0,"
                " updated_at TEXT NOT NULL"
                ")"
            )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS files ("
                " id TEXT PRIMARY KEY,"
                " sha256 TEXT NOT NULL,"
                " filename TEXT NOT NULL,"
                " size INTEGER NOT NULL,"
                " mime TEXT NOT NULL,"
                " path TEXT NOT NULL,"
                " created_at TEXT NOT NULL"
                ")"
            )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS import_log ("
                " id INTEGER PRIMARY KEY AUTOINCREMENT,"
                " filename TEXT NOT NULL,"
                " kind TEXT NOT NULL,"
                " status TEXT NOT NULL,"
                " detail TEXT,"
                " created_at TEXT NOT NULL"
                ")"
            )
            conn.commit()
            row = conn.execute("SELECT state_json, revision FROM app_state WHERE id = 1").fetchone()
            if row is None:
                seed = json.loads(SEED_FILE.read_text(encoding="utf-8"))
                conn.execute(
                    "INSERT INTO app_state (id, state_json, revision, updated_at) VALUES (1, ?, 0, ?)",
                    (json.dumps(seed, ensure_ascii=False), now_iso()),
                )
                conn.commit()
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    def _conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15)
        conn.row_factory = sqlite3.Row
        return conn

    # ----- state ----------------------------------------------------------------------
    def get_state(self) -> tuple[dict, int, str]:
        with self._conn() as conn:
            row = conn.execute("SELECT state_json, revision, updated_at FROM app_state WHERE id = 1").fetchone()
        if row is None:
            raise RuntimeError("state store not initialized")
        return json.loads(row["state_json"]), int(row["revision"]), row["updated_at"]

    def save_state(self, state: dict, reason: str = "client-save") -> dict:
        if not isinstance(state, dict):
            raise ValueError("state must be a JSON object")
        encoded = json.dumps(state, ensure_ascii=False)
        if len(encoded.encode("utf-8")) > 64 * 1024 * 1024:
            raise ValueError("state is too large")
        with self._write_lock:
            with self._conn() as conn:
                conn.execute(
                    "INSERT INTO app_state (id, state_json, revision, updated_at) VALUES (1, ?, 1, ?) "
                    "ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, "
                    "revision = app_state.revision + 1, updated_at = excluded.updated_at",
                    (encoded, now_iso()),
                )
                conn.commit()
                row = conn.execute("SELECT revision, updated_at FROM app_state WHERE id = 1").fetchone()
            self._backup_snapshot(encoded, reason)
        return {"revision": int(row["revision"]), "updatedAt": row["updated_at"]}

    def reset_state(self) -> dict:
        seed = json.loads(SEED_FILE.read_text(encoding="utf-8"))
        result = self.save_state(seed, reason="reset-seed")
        return {"state": seed, **result}

    def _backup_snapshot(self, encoded: str, reason: str):
        """Keep a small rolling set of backups without failing a save if disk is full."""
        try:
            safe_reason = "".join(c for c in reason if c.isalnum() or c in "-_")[:32] or "save"
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            target = self.backups_dir / f"state-{stamp}-{safe_reason}.json"
            if not target.exists():
                target.write_text(encoded, encoding="utf-8")
            backups = sorted(self.backups_dir.glob("state-*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
            for old in backups[30:]:
                old.unlink(missing_ok=True)
        except Exception:
            # A backup problem must never corrupt a successful primary save.
            pass

    # ----- uploads / files ------------------------------------------------------------
    def save_upload(self, file_id: str, filename: str, content: bytes, mime: str = "application/octet-stream") -> dict:
        import hashlib

        digest = hashlib.sha256(content).hexdigest()
        safe_name = "".join(c if (c.isalnum() or c in "._-") else "_" for c in filename)[:100] or "upload.bin"
        target_name = f"{digest[:16]}-{file_id[:8]}-{safe_name}"
        target = self.uploads_dir / target_name
        target.write_bytes(content)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        record = {
            "id": file_id, "sha256": digest, "filename": filename, "size": len(content),
            "mime": mime, "path": target.name, "created_at": now_iso(),
        }
        with self._conn() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO files (id, sha256, filename, size, mime, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (record["id"], record["sha256"], record["filename"], record["size"], record["mime"], record["path"], record["created_at"]),
            )
            conn.commit()
        return record

    def get_file(self, file_id: str) -> dict | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM files WHERE id = ?", (str(file_id),)).fetchone()
        return dict(row) if row else None

    def read_file_bytes(self, file_id: str) -> tuple[bytes, dict] | None:
        record = self.get_file(file_id)
        if not record:
            return None
        target = (self.uploads_dir / Path(record["path"]).name).resolve()
        try:
            target.relative_to(self.uploads_dir.resolve())
        except ValueError:
            return None
        if not target.is_file():
            return None
        return target.read_bytes(), record

    def log_import(self, filename: str, kind: str, status: str, detail: str = ""):
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO import_log (filename, kind, status, detail, created_at) VALUES (?, ?, ?, ?, ?)",
                (filename, kind, status, detail[:2000], now_iso()),
            )
            conn.commit()

    def recent_imports(self, limit: int = 20) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute("SELECT * FROM import_log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]

    def info(self) -> dict:
        with self._conn() as conn:
            state_row = conn.execute("SELECT revision, updated_at FROM app_state WHERE id = 1").fetchone()
            files = conn.execute("SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS size FROM files").fetchone()
        return {
            "db": str(self.db_path), "dataDir": str(self.data_dir),
            "revision": int(state_row["revision"]) if state_row else 0,
            "updatedAt": state_row["updated_at"] if state_row else None,
            "files": int(files["n"]), "fileBytes": int(files["size"]),
        }
