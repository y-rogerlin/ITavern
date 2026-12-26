#!/usr/bin/env python3
"""Build the downloadable official Stage plugin zip (deterministic output with an Ed25519 signature).

Usage (from the repository root):
    $env:LIN_TAVERN_PLUGIN_SIGNING_KEY = "$HOME/.itavern-release/official-stage-ed25519.pem"
    python tools/package_stage_plugin.py
    python tools/package_stage_plugin.py --frontend-dir plugins/stage/frontend-dist --output plugin-packages/stage-2.0.1.itavern-plugin.zip

The archive contains plugin.json (manifest with per-file sha256 hashes and a publisher signature
over the normalized manifest), backend/stage/** copied from plugins/stage/backend/stage, and
frontend/** copied from the built frontend directory. Core backend code is never included; the
frontend build must contain index.html. Packaging fails without LIN_TAVERN_PLUGIN_SIGNING_KEY;
--unsigned-dev explicitly produces an unsigned development archive that release trust rejects.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import pathlib
import sys
import uuid
import zipfile
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.sign_plugin_package import SIGNING_KEY_ENV, SigningError, resolve_signing_key, sign_plugin_manifest
DEFAULT_SOURCE_DIR = ROOT / "plugins" / "stage"
DEFAULT_FRONTEND_DIR = DEFAULT_SOURCE_DIR / "frontend-dist"
PLUGIN_ID = "stage"
PLUGIN_VERSION = "2.0.1"
PLUGIN_NAME = "ITavern 舞台"
PLUGIN_DESCRIPTION = "可选演出舞台插件：事件驱动的角色演出、世界演算、记忆与媒体。"
DEFAULT_OUTPUT = ROOT / "plugin-packages" / f"{PLUGIN_ID}-{PLUGIN_VERSION}.itavern-plugin.zip"
_FIXED_DATE = (2026, 1, 1, 0, 0, 0)
_REQUIRED_BACKEND = ("__init__.py", "service.py", "schema.sql")


class PackageError(Exception):
    pass


def _collect_tree(root: pathlib.Path, zip_prefix: str) -> dict[str, bytes]:
    collected: dict[str, bytes] = {}
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root)
        if any(part == "__pycache__" or part.startswith(".") for part in rel.parts):
            continue
        if path.suffix.lower() in (".pyc", ".pyo") or path.name in ("Thumbs.db", "desktop.ini"):
            continue
        collected[f"{zip_prefix}/{rel.as_posix()}"] = path.read_bytes()
    return collected


def collect_stage_files(source_dir: str | pathlib.Path = DEFAULT_SOURCE_DIR,
                        frontend_dir: str | pathlib.Path = DEFAULT_FRONTEND_DIR) -> dict[str, bytes]:
    source = pathlib.Path(source_dir).expanduser().resolve()
    backend_root = source / "backend" / "stage"
    if not backend_root.is_dir():
        raise PackageError(f"stage backend source not found: {backend_root}")
    for required in _REQUIRED_BACKEND:
        if not (backend_root / required).is_file():
            raise PackageError(f"stage backend source is missing {required}: {backend_root}")
    frontend_root = pathlib.Path(frontend_dir).expanduser().resolve()
    if not (frontend_root / "index.html").is_file():
        raise PackageError(f"frontend build not found: {frontend_root / 'index.html'} (build the plugin SPA into plugins/stage/frontend-dist or pass --frontend-dir)")
    files = _collect_tree(backend_root, "backend/stage")
    files.update(_collect_tree(frontend_root, "frontend"))
    if "frontend/index.html" not in files:
        raise PackageError("frontend build must contain index.html")
    if "backend/stage/service.py" not in files:
        raise PackageError("backend/stage/service.py was not collected")
    return files


def build_manifest(files: dict[str, bytes]) -> dict[str, Any]:
    listed = []
    for rel in sorted(files):
        data = files[rel]
        listed.append({"path": rel, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
    return {
        "id": PLUGIN_ID,
        "name": PLUGIN_NAME,
        "description": PLUGIN_DESCRIPTION,
        "version": PLUGIN_VERSION,
        "apiVersion": 1,
        "capabilities": ["stage"],
        "backend": {"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"},
        "frontend": {"path": "frontend", "entry": "index.html"},
        "files": listed,
    }


def _write_zip(entries: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for rel in sorted(entries):
            info = zipfile.ZipInfo(rel, date_time=_FIXED_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, entries[rel], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    return buffer.getvalue()


def build_stage_package_bytes(source_dir: str | pathlib.Path = DEFAULT_SOURCE_DIR,
                              frontend_dir: str | pathlib.Path = DEFAULT_FRONTEND_DIR, *,
                              signing_key: Any = None,
                              allow_unsigned: bool = False) -> tuple[bytes, dict[str, Any]]:
    key_path: Any = signing_key if signing_key is not None else (os.environ.get(SIGNING_KEY_ENV, "").strip() or None)
    key: Any = None
    if key_path is not None:
        try:
            key = resolve_signing_key(key_path)
        except SigningError as exc:
            raise PackageError(str(exc)) from exc
    elif not allow_unsigned:
        raise PackageError(f"{SIGNING_KEY_ENV} is not set; refusing to build an unsigned release package (use --unsigned-dev for an explicitly unsigned development build)")
    files = collect_stage_files(source_dir, frontend_dir)
    manifest = build_manifest(files)
    if key is not None:
        manifest = sign_plugin_manifest(manifest, key)
    manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    entries = dict(files)
    entries["plugin.json"] = manifest_bytes
    return _write_zip(entries), manifest


build_package_bytes = build_stage_package_bytes


def package_stage_plugin(output: str | pathlib.Path = DEFAULT_OUTPUT,
                         source_dir: str | pathlib.Path = DEFAULT_SOURCE_DIR,
                         frontend_dir: str | pathlib.Path = DEFAULT_FRONTEND_DIR, *,
                         signing_key: Any = None,
                         allow_unsigned: bool = False) -> dict[str, Any]:
    raw, manifest = build_stage_package_bytes(source_dir, frontend_dir, signing_key=signing_key, allow_unsigned=allow_unsigned)
    target = pathlib.Path(output).expanduser().resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".{target.name}.{uuid.uuid4().hex}.tmp"
    try:
        tmp.write_bytes(raw)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return {
        "path": str(target),
        "id": manifest["id"],
        "version": manifest["version"],
        "size": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "files": len(manifest["files"]) + 1,
        "signed": "signature" in manifest,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build the official Stage plugin zip (Ed25519-signed manifest + backend + built frontend).")
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT), help="output zip path (default: plugin-packages/stage-2.0.1.itavern-plugin.zip)")
    parser.add_argument("--source-dir", default=str(DEFAULT_SOURCE_DIR), help="plugin source root containing backend/stage (default: plugins/stage)")
    parser.add_argument("--frontend-dir", default=str(DEFAULT_FRONTEND_DIR), help="built frontend directory containing index.html (default: plugins/stage/frontend-dist)")
    parser.add_argument("--unsigned-dev", action="store_true", help="explicitly allow an unsigned development archive (release installs reject it)")
    args = parser.parse_args(argv)
    try:
        info = package_stage_plugin(output=args.output, source_dir=args.source_dir, frontend_dir=args.frontend_dir, allow_unsigned=args.unsigned_dev)
    except (PackageError, OSError) as exc:
        sys.stderr.write(f"package_stage_plugin: {exc}\n")
        return 2
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
