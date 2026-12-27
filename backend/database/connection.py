from __future__ import annotations

import os
import sqlite3
import uuid
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
DATA_DIR = Path(os.environ.get("LIN_TAVERN_DATA_DIR") or (ROOT / "data"))
DB_PATH = DATA_DIR / "lin-tavern.db"
UPLOADS_DIR = DATA_DIR / "uploads"
BACKUPS_DIR = DATA_DIR / "backups"
SCHEMA_FILE = Path(__file__).resolve().parent / "schema.sql"


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


def connect(path: Path | str | None = None) -> sqlite3.Connection:
    target = Path(path) if path else DB_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


def init_db(path: Path | str | None = None) -> None:
    target = Path(path) if path else DB_PATH
    base = target.parent
    base.mkdir(parents=True, exist_ok=True)
    (base / "uploads").mkdir(parents=True, exist_ok=True)
    (base / "backups").mkdir(parents=True, exist_ok=True)
    conn = connect(target)
    try:
        conn.executescript(SCHEMA_FILE.read_text(encoding="utf-8"))
        _ensure_columns(conn)
        _allow_blank_sessions(conn)
    finally:
        conn.close()


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Idempotent in-place migrations for databases created before typed models/configs."""
    wanted = {
        "providers": {"kind": "TEXT NOT NULL DEFAULT 'chat'", "extra_params_json": "TEXT NOT NULL DEFAULT '{}'", "extra_headers_json": "TEXT NOT NULL DEFAULT '{}'"},
        "presets": {"kind": "TEXT NOT NULL DEFAULT 'chat'", "extra_params_json": "TEXT NOT NULL DEFAULT '{}'", "extra_headers_json": "TEXT NOT NULL DEFAULT '{}'"},
        "sessions": {"config_id": "TEXT", "direct_provider_id": "TEXT REFERENCES providers(id) ON DELETE SET NULL", "title_locked": "INTEGER NOT NULL DEFAULT 0"},
        "characters": {"stage_actor": "INTEGER NOT NULL DEFAULT 0"},
        "world_entries": {"entity_kind": "TEXT NOT NULL DEFAULT ''"},
    }
    for table, columns in wanted.items():
        existing = {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        for name, decl in columns.items():
            if name not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_config ON sessions(config_id)")


def _allow_blank_sessions(conn: sqlite3.Connection) -> None:
    """Atomically relax the legacy NOT NULL character binding so blank conversations need no fake character card."""
    info = conn.execute("PRAGMA table_info(sessions)").fetchall()
    char_col = next((r for r in info if r[1] == "character_id"), None)
    has_direct = any(r[1] == "direct_provider_id" for r in info)
    if char_col is not None and not int(char_col[3]) and has_direct:
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_config ON sessions(config_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_direct_model ON sessions(direct_provider_id)")
        return
    conn.execute("PRAGMA foreign_keys = OFF")
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DROP TABLE IF EXISTS sessions_blank_migration")
        conn.execute("""CREATE TABLE sessions_blank_migration (
          id TEXT PRIMARY KEY,
          character_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
          title TEXT NOT NULL DEFAULT '新会话',
          title_locked INTEGER NOT NULL DEFAULT 0,
          preview TEXT NOT NULL DEFAULT '',
          pinned INTEGER NOT NULL DEFAULT 0,
          preset_id TEXT,
          config_id TEXT,
          direct_provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
          appearance_json TEXT,
          memory_source_id TEXT,
          next_sequence INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )""")
        conn.execute("""INSERT INTO sessions_blank_migration(id,character_id,title,title_locked,preview,pinned,preset_id,config_id,direct_provider_id,appearance_json,memory_source_id,next_sequence,created_at,updated_at)
          SELECT id,character_id,title,title_locked,preview,pinned,preset_id,config_id,direct_provider_id,appearance_json,memory_source_id,next_sequence,created_at,updated_at FROM sessions""")
        conn.execute("DROP TABLE sessions")
        conn.execute("ALTER TABLE sessions_blank_migration RENAME TO sessions")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_character ON sessions(character_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(pinned DESC, updated_at DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_config ON sessions(config_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_direct_model ON sessions(direct_provider_id)")
        if conn.execute("PRAGMA foreign_key_check").fetchall():
            raise sqlite3.IntegrityError("foreign key check failed while migrating blank conversations")
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.execute("PRAGMA foreign_keys = ON")


def transaction(conn: sqlite3.Connection):
    """Context manager for an immediate SQLite transaction."""
    class _Tx:
        def __enter__(self):
            conn.execute("BEGIN IMMEDIATE")
            return conn
        def __exit__(self, exc_type, exc, tb):
            if exc_type:
                conn.execute("ROLLBACK")
            else:
                conn.execute("COMMIT")
            return False
    return _Tx()
