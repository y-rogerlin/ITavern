#!/usr/bin/env python3
"""ITavern master-key lifecycle CLI.

Encryption at rest uses one 32-byte master key (AES-256-GCM). The server resolves it in this order:
  1. environment variable LIN_TAVERN_MASTER_KEY (base64 / url-base64 / hex, optional base64: or hex: prefix)
  2. environment variable LIN_TAVERN_MASTER_KEY_FILE (must exist)
  3. <data-dir>/../.secrets/master.key (auto-generated mode 0600 on first start)

Commands never print key bytes; they only print paths and a short key fingerprint.

Typical rotation:
  1. Stop the ITavern backend (no concurrent writers).
  2. python tools/secrets_cli.py init-key --key-file /secure/new-master.key
  3. python tools/secrets_cli.py backup-key --key-file <current key file> --out /secure/backup/master.key
  4. python tools/secrets_cli.py rotate --old-key-file <current key file> --new-key-file /secure/new-master.key --data-dir <data dir>
     (a consistent SQLite backup is written to <data-dir>/backups/pre-rotate-*.db first unless --no-backup)
  5. Point LIN_TAVERN_MASTER_KEY_FILE at the new key, or replace the default .secrets/master.key, then start ITavern.
     Keep the old key + pre-rotation backup until you have verified the new key works.
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.security import (  # noqa: E402
    ENV_MASTER_KEY_FILE,
    SecretBox,
    SecretError,
    default_key_path,
    fingerprint_key,
    init_key_file,
    is_encrypted,
    read_master_key_file,
    resolve_master_key,
)

TARGETS = (
    ("providers", (("api_key", "api_key"), ("extra_params_json", "extra_params"), ("extra_headers_json", "extra_headers"))),
    ("presets", (("params_json", "params"), ("extra_params_json", "extra_params"), ("extra_headers_json", "extra_headers"))),
)
EMPTY_JSON = ("{}", "[]", "null", '""')


def _context(table: str, row_id: str, field: str) -> str:
    return f"{table}:{row_id}:{field}"


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _data_dir(value) -> Path:
    return Path(value or os.environ.get("LIN_TAVERN_DATA_DIR") or (ROOT / "data")).expanduser().resolve()


def _chmod_private(path: Path) -> None:
    if os.name == "posix":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def _iter_values(conn, table: str, columns):
    col_sql = ", ".join(col for col, _ in columns)
    for row in conn.execute(f"SELECT id, {col_sql} FROM {table}").fetchall():
        rid = str(row["id"])
        for col, field in columns:
            value = row[col]
            if value is None or value == "":
                continue
            if col != "api_key" and value in EMPTY_JSON:
                continue
            yield table, rid, col, field, value


def _open_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def _backup_database(db_path: Path, backup_path: Path) -> Path:
    if backup_path.resolve() == db_path.resolve():
        raise SecretError("备份路径不能与数据库相同。")
    backup_path.parent.mkdir(parents=True, exist_ok=True)
    source = sqlite3.connect(str(db_path), timeout=30)
    try:
        dest = sqlite3.connect(str(backup_path))
        try:
            source.backup(dest)
        finally:
            dest.close()
    finally:
        source.close()
    _chmod_private(backup_path)
    return backup_path


def cmd_status(args) -> tuple[dict, int]:
    data_dir = _data_dir(args.data_dir)
    db_path = data_dir / "lin-tavern.db"
    out = {
        "ok": True,
        "action": "status",
        "dataDir": str(data_dir),
        "dbPath": str(db_path),
        "dbExists": db_path.is_file(),
        "key": {"available": False, "source": None, "keyFile": None, "fingerprint": None, "defaultKeyFile": str(default_key_path(data_dir))},
        "columns": {},
        "pendingMigration": 0,
        "errors": [],
    }
    box = None
    try:
        box = SecretBox(data_dir, create=False)
        out["key"].update({"available": True, "source": box.source, "keyFile": str(box.key_path.resolve()) if box.key_path else None, "fingerprint": box.fingerprint})
    except SecretError as exc:
        out["ok"] = False
        out["key"]["source"] = "env" if os.environ.get("LIN_TAVERN_MASTER_KEY", "").strip() else ("env_file" if os.environ.get(ENV_MASTER_KEY_FILE, "").strip() else "default_file")
        out["key"]["error"] = str(exc)
    if not db_path.is_file():
        return out, 0 if out["ok"] else 1
    try:
        conn = _open_db(db_path)
    except sqlite3.Error as exc:
        out["ok"] = False
        out["errors"].append(f"cannot open database: {type(exc).__name__}")
        return out, 1
    try:
        for table, columns in TARGETS:
            try:
                rows = conn.execute(f"SELECT id, {', '.join(col for col, _ in columns)} FROM {table}").fetchall()
            except sqlite3.Error as exc:
                out["ok"] = False
                out["errors"].append(f"{table}: {type(exc).__name__}: {exc}")
                continue
            for col, field in columns:
                stats = {"rows": len(rows), "encrypted": 0, "plaintext": 0, "empty": 0, "unreadable": 0}
                for row in rows:
                    value = row[col]
                    if value is None or value == "" or (col != "api_key" and value in EMPTY_JSON):
                        stats["empty"] += 1
                        continue
                    if not is_encrypted(value):
                        stats["plaintext"] += 1
                        out["pendingMigration"] += 1
                        continue
                    stats["encrypted"] += 1
                    if box is not None:
                        try:
                            box.decrypt(value, _context(table, str(row["id"]), field))
                        except SecretError:
                            stats["unreadable"] += 1
                            out["ok"] = False
                out["columns"][f"{table}.{col}"] = stats
    finally:
        conn.close()
    if out["pendingMigration"] or any(v["unreadable"] for v in out["columns"].values()):
        out["ok"] = False
    return out, 0 if out["ok"] else 1


def cmd_init_key(args) -> tuple[dict, int]:
    data_dir = _data_dir(args.data_dir)
    key_path = Path(args.key_file).expanduser() if args.key_file else default_key_path(data_dir)
    try:
        material, target = init_key_file(key_path, overwrite=bool(args.force))
    except FileExistsError:
        return {"ok": False, "action": "init-key", "error": f"主密钥文件已存在：{key_path}（如需替换请显式加 --force；已有数据请改用 rotate）"}, 1
    except SecretError as exc:
        return {"ok": False, "action": "init-key", "error": str(exc)}, 1
    return {"ok": True, "action": "init-key", "keyFile": str(target.resolve()), "fingerprint": fingerprint_key(material), "replaced": bool(args.force)}, 0


def cmd_backup_key(args) -> tuple[dict, int]:
    data_dir = _data_dir(args.data_dir)
    out_path = Path(args.out).expanduser()
    try:
        if args.key_file:
            material = read_master_key_file(Path(args.key_file).expanduser())
            source = str(Path(args.key_file).expanduser().resolve())
        else:
            material, origin, origin_path = resolve_master_key(data_dir, create=False)
            source = str(origin_path.resolve()) if origin_path else origin
        _material, target = init_key_file(out_path, material=material, overwrite=bool(args.force))
    except FileExistsError:
        return {"ok": False, "action": "backup-key", "error": f"备份文件已存在：{out_path}（如需覆盖请显式加 --force）"}, 1
    except SecretError as exc:
        return {"ok": False, "action": "backup-key", "error": str(exc)}, 1
    return {"ok": True, "action": "backup-key", "source": source, "backupFile": str(target.resolve()), "fingerprint": fingerprint_key(material)}, 0


def _rotate_rows(conn, old_box: SecretBox, new_box: SecretBox) -> dict:
    counts = {"reencrypted": 0, "alreadyCurrent": 0, "plaintextSealed": 0}
    for table, columns in TARGETS:
        rows = conn.execute(f"SELECT id, {', '.join(col for col, _ in columns)} FROM {table}").fetchall()
        for row in rows:
            rid = str(row["id"])
            updates: dict[str, str] = {}
            for col, field in columns:
                value = row[col]
                if value is None or value == "" or (col != "api_key" and value in EMPTY_JSON):
                    continue
                context = _context(table, rid, field)
                if not is_encrypted(value):
                    updates[col] = new_box.encrypt(value, context)
                    counts["plaintextSealed"] += 1
                    continue
                try:
                    plain = old_box.decrypt(value, context)
                except SecretError:
                    try:
                        new_box.decrypt(value, context)
                    except SecretError:
                        raise SecretError(f"无法用旧密钥或新密钥解密 {table}.{col}（id={rid}）；请确认旧密钥与数据目录，未提交任何修改。") from None
                    counts["alreadyCurrent"] += 1
                    continue
                updates[col] = new_box.encrypt(plain, context)
                counts["reencrypted"] += 1
            if updates:
                sets = ", ".join(f"{col}=?" for col in updates)
                conn.execute(f"UPDATE {table} SET {sets} WHERE id=?", [*updates.values(), rid])
    for table, columns in TARGETS:
        for _table, _rid, _col, _field, value in _iter_values(conn, table, columns):
            if is_encrypted(value):
                new_box.decrypt(value, _context(table, _rid, _field))
    return counts


def _migrate_rows(conn, box: SecretBox) -> dict:
    counts = {"plaintextSealed": 0, "verified": 0, "alreadyCurrent": 0}
    for table, columns in TARGETS:
        rows = conn.execute(f"SELECT id, {', '.join(col for col, _ in columns)} FROM {table}").fetchall()
        for row in rows:
            rid = str(row["id"])
            updates: dict[str, str] = {}
            for col, field in columns:
                value = row[col]
                if value is None or value == "" or (col != "api_key" and value in EMPTY_JSON):
                    continue
                context = _context(table, rid, field)
                if not is_encrypted(value):
                    updates[col] = box.encrypt(value, context)
                    counts["plaintextSealed"] += 1
                else:
                    box.decrypt(value, context)
                    counts["verified"] += 1
            if updates:
                sets = ", ".join(f"{col}=?" for col in updates)
                conn.execute(f"UPDATE {table} SET {sets} WHERE id=?", [*updates.values(), rid])
    return counts


def _run_transaction(conn, action):
    conn.execute("BEGIN IMMEDIATE")
    try:
        result = action()
        conn.execute("COMMIT")
        return result
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise


def cmd_rotate(args) -> tuple[dict, int]:
    data_dir = _data_dir(args.data_dir)
    db_path = data_dir / "lin-tavern.db"
    if not db_path.is_file():
        return {"ok": False, "action": "rotate", "error": f"数据库不存在：{db_path}"}, 1
    old_path = Path(args.old_key_file).expanduser()
    new_path = Path(args.new_key_file).expanduser()
    old_material = read_master_key_file(old_path)
    new_material = read_master_key_file(new_path)
    old_box = SecretBox(key=old_material)
    new_box = SecretBox(key=new_material)
    backup_path = None
    if not args.no_backup:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        target = Path(args.backup).expanduser() if args.backup else data_dir / "backups" / f"pre-rotate-{stamp}.db"
        if target.exists() and not args.force:
            return {"ok": False, "action": "rotate", "error": f"备份文件已存在：{target}（请指定其他 --backup 或加 --force）"}, 1
        backup_path = _backup_database(db_path, target)
    conn = _open_db(db_path)
    try:
        counts = _run_transaction(conn, lambda: _rotate_rows(conn, old_box, new_box))
    finally:
        conn.close()
    return {
        "ok": True,
        "action": "rotate",
        "dataDir": str(data_dir),
        "db": str(db_path),
        "oldFingerprint": old_box.fingerprint,
        "newFingerprint": new_box.fingerprint,
        "backup": str(backup_path) if backup_path else None,
        "completedAt": _now_iso(),
        **counts,
    }, 0


def cmd_reencrypt(args) -> tuple[dict, int]:
    data_dir = _data_dir(args.data_dir)
    db_path = data_dir / "lin-tavern.db"
    if not db_path.is_file():
        return {"ok": False, "action": "reencrypt", "error": f"数据库不存在：{db_path}"}, 1
    if args.key_file:
        material = read_master_key_file(Path(args.key_file).expanduser())
    else:
        material, _origin, _path = resolve_master_key(data_dir, create=False)
    box = SecretBox(key=material)
    backup_path = None
    if args.backup:
        backup_path = _backup_database(db_path, Path(args.backup).expanduser())
    conn = _open_db(db_path)
    try:
        counts = _run_transaction(conn, lambda: _migrate_rows(conn, box))
    finally:
        conn.close()
    return {"ok": True, "action": "reencrypt", "dataDir": str(data_dir), "db": str(db_path), "keyFingerprint": box.fingerprint, "backup": str(backup_path) if backup_path else None, "completedAt": _now_iso(), **counts}, 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="secrets_cli.py",
        description="ITavern master-key lifecycle and encryption-at-rest status. Never prints key bytes.",
        epilog=__doc__.split("Typical rotation:", 1)[-1].rstrip(),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")

    p = sub.add_parser("status", help="show key source/fingerprint and per-column encrypted/plaintext/unreadable counts")
    p.add_argument("--data-dir", default=None, help="data directory (default: LIN_TAVERN_DATA_DIR or <repo>/data)")
    p.set_defaults(handler=cmd_status)

    p = sub.add_parser("init-key", help="generate a new 32-byte key file (0600; refuses to overwrite without --force)")
    p.add_argument("--key-file", default=None, help="target key file (default: <data-dir>/../.secrets/master.key)")
    p.add_argument("--data-dir", default=None, help="data directory used to derive the default key path")
    p.add_argument("--force", action="store_true", help="replace an existing key file (makes data encrypted with the old key unreadable)")
    p.set_defaults(handler=cmd_init_key)

    p = sub.add_parser("backup-key", help="write a private copy of the current master key to --out (refuses to overwrite without --force)")
    p.add_argument("--key-file", default=None, help="source key file (default: resolve like the server, via env or default key file)")
    p.add_argument("--out", required=True, help="backup key file path (created with mode 0600)")
    p.add_argument("--data-dir", default=None, help="data directory used when --key-file is omitted")
    p.add_argument("--force", action="store_true", help="overwrite an existing backup file")
    p.set_defaults(handler=cmd_backup_key)

    p = sub.add_parser("rotate", help="re-encrypt the database from --old-key-file to --new-key-file in one transaction (with a consistent DB backup)")
    p.add_argument("--old-key-file", required=True, help="current master key file")
    p.add_argument("--new-key-file", required=True, help="new master key file")
    p.add_argument("--data-dir", required=True, help="data directory containing lin-tavern.db (stop the backend first)")
    p.add_argument("--backup", default=None, help="pre-rotation SQLite backup path (default: <data-dir>/backups/pre-rotate-<timestamp>.db)")
    p.add_argument("--no-backup", action="store_true", help="skip the pre-rotation database backup")
    p.add_argument("--force", action="store_true", help="allow replacing an existing backup file")
    p.set_defaults(handler=cmd_rotate)

    p = sub.add_parser("reencrypt", help="encrypt any remaining plaintext secret columns in place and verify existing ciphertext with the resolved key")
    p.add_argument("--data-dir", required=True, help="data directory containing lin-tavern.db (stop the backend first)")
    p.add_argument("--key-file", default=None, help="key file to use (default: resolve like the server via env or default key file)")
    p.add_argument("--backup", default=None, help="optional SQLite backup path written before changes")
    p.set_defaults(handler=cmd_reencrypt)
    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError, OSError):
        pass
    try:
        out, code = args.handler(args)
    except SecretError as exc:
        out, code = {"ok": False, "action": getattr(args, "command", None), "error": str(exc)}, 1
    except Exception as exc:  # keep CLI output JSON and free of tracebacks/key material
        out, code = {"ok": False, "action": getattr(args, "command", None), "error": f"{type(exc).__name__}: {exc}"}, 1
    json.dump(out, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
