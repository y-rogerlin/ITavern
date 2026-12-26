"""Plugin manager for optional ITavern plugins.

The core distribution ships no stage runtime. Official stage packages are self-contained
Ed25519-signed zip archives installed under ``<plugins_dir>/<id>/<version>``; the stage backend is
imported from there only while the plugin is installed and enabled. Core data (including stage
SQLite tables) is never deleted by uninstall.

New installs and upgrades require a publisher signature from a pinned trusted public key. Already
installed packages are activated from their recorded per-file hashes, so upgrading the core does not
brick a legacy unsigned installation.
"""
from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import hmac
import importlib
import io
import json
import os
import pathlib
import re
import shutil
import stat
import sys
import tempfile
import threading
import uuid
import zipfile
import zlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from .stage_host import StageHost

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLUGIN_API_VERSION = 1
STAGE_PLUGIN_ID = "stage"
REGISTRY_VERSION = 1
MAX_PACKAGE_BYTES = 40 * 1024 * 1024
MAX_INSTALL_JSON_BYTES = 64 * 1024 * 1024
MAX_PACKAGE_ENTRIES = 500
MAX_UNCOMPRESSED_BYTES = 160 * 1024 * 1024
MAX_SINGLE_FILE_BYTES = 100 * 1024 * 1024
MAX_MANIFEST_BYTES = 256 * 1024
PLUGIN_SIGNATURE_SCHEME = "Ed25519"
PLUGIN_SIGNATURE_BYTES = 64
PLUGIN_SIGNATURE_CONTEXT = b"itavern-plugin-manifest-v1\n"
PLUGIN_TRUST_VERSION = 1
MAX_TRUSTED_KEYS = 32
TRUSTED_KEYS_ENV = "LIN_TAVERN_PLUGIN_TRUSTED_KEYS"
OFFICIAL_PLUGIN_TRUST_FILE = ROOT / "backend" / "plugin-trust.json"

_ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,39}$")
_VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$")
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
_CAPABILITY_RE = re.compile(r"^[a-z][a-z0-9._-]{0,39}$")
_WINDOWS_RESERVED = {"con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
                     "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"}
_CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".avif": "image/avif",
    ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".eot": "application/vnd.ms-fontobject",
    ".wasm": "application/wasm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
    ".mp4": "video/mp4", ".webm": "video/webm",
}


class PluginError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "plugin_error", **extra):
        super().__init__(message)
        self.message = message
        self.status = int(status)
        self.code = code
        self.extra = {k: v for k, v in extra.items() if v is not None}


def _log(message: str) -> None:
    try:
        sys.stderr.write(f"[itavern] {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _safe_rel_path(name: Any) -> str:
    """Validate an archive/installed relative path; returns a forward-slash canonical path."""
    if not isinstance(name, str) or not name:
        raise PluginError("invalid path in package", 400, "invalid_path")
    if len(name) > 400 or "\x00" in name or "\\" in name or name.startswith("/"):
        raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
    if re.match(r"^[A-Za-z]:", name):
        raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
    parts = name.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
        if any(ord(ch) < 32 for ch in part) or any(ch in '<>:"|?*' for ch in part):
            raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
        if part.endswith(".") or part.endswith(" ") or part.startswith(" "):
            raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
        if part.split(".", 1)[0].lower() in _WINDOWS_RESERVED:
            raise PluginError(f"unsafe path in package: {name!r}", 400, "invalid_path")
    return "/".join(parts)


def _normalize_backend(value: Any, plugin_id: str) -> dict[str, str] | None:
    if value is None or value == "" or value == {}:
        if plugin_id == STAGE_PLUGIN_ID:
            raise PluginError("stage plugin manifest requires a backend declaration", 400, "invalid_manifest")
        return None
    if plugin_id != STAGE_PLUGIN_ID:
        raise PluginError("backend code is only supported by the official stage plugin", 400, "unsupported_plugin")
    if isinstance(value, str):
        rel = _safe_rel_path(value.strip("/"))
        if rel in ("backend", "backend/stage"):
            return {"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"}
        raise PluginError("unsupported backend path in stage manifest", 400, "invalid_manifest")
    if isinstance(value, dict):
        path = value.get("path", value.get("root", "backend"))
        package = value.get("package", "stage")
        module = value.get("module", "stage.service")
        service = value.get("service", value.get("entry", "StageService"))
        path_text = path.strip("/") if isinstance(path, str) else ""
        if path_text != "backend" or package != "stage" or module != "stage.service" or service != "StageService":
            raise PluginError("unsupported stage backend declaration", 400, "invalid_manifest")
        return {"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"}
    raise PluginError("manifest backend must be an object or string", 400, "invalid_manifest")


def _normalize_frontend(value: Any, plugin_id: str) -> dict[str, str] | None:
    if value is None or value == "" or value == {}:
        if plugin_id == STAGE_PLUGIN_ID:
            raise PluginError("stage plugin manifest requires frontend/index.html", 400, "invalid_manifest")
        return None
    if isinstance(value, str):
        rel = _safe_rel_path(value.strip("/"))
        if rel == "index.html":
            raise PluginError("frontend must live in its own directory", 400, "invalid_manifest")
        if rel.endswith("/index.html"):
            root, entry = rel[: -len("/index.html")], "index.html"
        else:
            root, entry = rel, "index.html"
    elif isinstance(value, dict):
        root_value = value.get("path", value.get("root", "frontend"))
        entry_value = value.get("entry", "index.html")
        if not isinstance(root_value, str) or not isinstance(entry_value, str):
            raise PluginError("manifest frontend is invalid", 400, "invalid_manifest")
        root = _safe_rel_path(root_value.strip("/"))
        entry = _safe_rel_path(entry_value.strip("/"))
    else:
        raise PluginError("manifest frontend must be an object or string", 400, "invalid_manifest")
    if entry != "index.html":
        raise PluginError("manifest frontend entry must be index.html", 400, "invalid_manifest")
    if plugin_id == STAGE_PLUGIN_ID and root != "frontend":
        raise PluginError("stage plugin frontend must live under frontend/", 400, "invalid_manifest")
    return {"path": root, "entry": entry}


def _validate_manifest(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise PluginError("plugin.json must be a JSON object", 400, "invalid_manifest")
    pid = value.get("id")
    if not isinstance(pid, str) or not _ID_RE.fullmatch(pid):
        raise PluginError("plugin.json id is invalid", 400, "invalid_manifest")
    version = value.get("version")
    if not isinstance(version, str) or not _VERSION_RE.fullmatch(version) or len(version) > 64:
        raise PluginError("plugin.json version is invalid", 400, "invalid_manifest")
    name = value.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 120:
        raise PluginError("plugin.json name is invalid", 400, "invalid_manifest")
    description = value.get("description", "")
    if not isinstance(description, str) or len(description) > 4000:
        raise PluginError("plugin.json description is invalid", 400, "invalid_manifest")
    api_version = value.get("apiVersion")
    if isinstance(api_version, bool) or api_version != PLUGIN_API_VERSION:
        raise PluginError(f"unsupported plugin apiVersion (expected {PLUGIN_API_VERSION})", 400, "unsupported_api_version")
    signature: str | None = None
    if "signature" in value:
        raw_signature = value["signature"]
        if not isinstance(raw_signature, str) or len(raw_signature) > 128:
            raise PluginError("plugin.json signature must be a base64 Ed25519 signature", 400, "invalid_signature")
        try:
            signature_bytes = base64.b64decode(raw_signature, validate=True)
        except (binascii.Error, ValueError):
            raise PluginError("plugin.json signature must be a base64 Ed25519 signature", 400, "invalid_signature")
        if len(signature_bytes) != PLUGIN_SIGNATURE_BYTES or base64.b64encode(signature_bytes).decode("ascii") != raw_signature:
            raise PluginError("plugin.json signature must be a base64 Ed25519 signature", 400, "invalid_signature")
        signature = raw_signature
    raw_caps = value.get("capabilities", ["stage"] if pid == STAGE_PLUGIN_ID else [])
    if not isinstance(raw_caps, list) or len(raw_caps) > 20:
        raise PluginError("plugin.json capabilities is invalid", 400, "invalid_manifest")
    capabilities: list[str] = []
    for cap in raw_caps:
        if not isinstance(cap, str) or not _CAPABILITY_RE.fullmatch(cap):
            raise PluginError("plugin.json capabilities is invalid", 400, "invalid_manifest")
        if cap not in capabilities:
            capabilities.append(cap)
    backend = _normalize_backend(value.get("backend"), pid)
    frontend = _normalize_frontend(value.get("frontend"), pid)
    raw_files = value.get("files")
    if not isinstance(raw_files, list) or not raw_files:
        raise PluginError("plugin.json files must be a non-empty list", 400, "invalid_manifest")
    if len(raw_files) > MAX_PACKAGE_ENTRIES:
        raise PluginError("plugin.json lists too many files", 400, "too_many_entries")
    files: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_files:
        if not isinstance(item, dict):
            raise PluginError("plugin.json files entries must be objects", 400, "invalid_manifest")
        rel = _safe_rel_path(item.get("path"))
        if rel.casefold() == "plugin.json":
            raise PluginError("plugin.json must not list itself in files", 400, "invalid_manifest")
        key = rel.casefold()
        if key in seen:
            raise PluginError(f"duplicate file in manifest: {rel}", 400, "invalid_manifest")
        seen.add(key)
        sha = item.get("sha256")
        if not isinstance(sha, str) or not _SHA_RE.fullmatch(sha.lower()):
            raise PluginError(f"invalid sha256 for {rel}", 400, "invalid_manifest")
        entry: dict[str, Any] = {"path": rel, "sha256": sha.lower()}
        size = item.get("size")
        if size is not None:
            if isinstance(size, bool) or not isinstance(size, int) or size < 0 or size > MAX_SINGLE_FILE_BYTES:
                raise PluginError(f"invalid size for {rel}", 400, "invalid_manifest")
            entry["size"] = size
        files.append(entry)
    if pid == STAGE_PLUGIN_ID:
        required = ["backend/stage/__init__.py", "backend/stage/service.py", "backend/stage/schema.sql"]
        if frontend is not None:
            required.append(f"{frontend['path']}/{frontend['entry']}")
        listed = {entry["path"].casefold() for entry in files}
        for rel in required:
            if rel.casefold() not in listed:
                raise PluginError(f"manifest files are missing required entry: {rel}", 400, "invalid_manifest")
    manifest: dict[str, Any] = {
        "id": pid, "name": name, "description": description, "version": version,
        "apiVersion": PLUGIN_API_VERSION, "capabilities": capabilities,
        "backend": backend, "frontend": frontend, "files": files,
    }
    if signature is not None:
        manifest["signature"] = signature
    return manifest


def normalize_plugin_manifest(value: Any) -> dict[str, Any]:
    """Validate a manifest and return the normalized fields covered by its signature."""
    return _validate_manifest(value)


def plugin_manifest_signature_payload(manifest: dict[str, Any]) -> bytes:
    """Return the domain-separated canonical bytes signed by the publisher.

    The signature covers every normalized manifest field (including all per-file SHA-256 hashes)
    except ``signature`` itself. Raw JSON whitespace, key order and ignored extension fields are
    not covered; runtime behavior only depends on the normalized fields.
    """
    unsigned = {key: item for key, item in manifest.items() if key != "signature"}
    normalized = _validate_manifest(unsigned)
    canonical = json.dumps(normalized, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return PLUGIN_SIGNATURE_CONTEXT + canonical


def _ed25519_types():
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except Exception as exc:
        raise PluginError("Ed25519 plugin signature verification is unavailable; install the cryptography package", 500, "plugin_trust_unavailable") from exc
    return InvalidSignature, serialization, Ed25519PublicKey


def load_trusted_plugin_keys(source: str | os.PathLike[str] | None = None) -> tuple[Any, ...]:
    """Load pinned Ed25519 public keys from a trust bundle.

    ``source`` defaults to the LIN_TAVERN_PLUGIN_TRUSTED_KEYS file when that variable is non-empty,
    otherwise to the built-in official trust bundle. Configuration errors fail closed.
    """
    if source is None:
        configured = os.environ.get(TRUSTED_KEYS_ENV, "").strip()
        path = pathlib.Path(configured).expanduser() if configured else OFFICIAL_PLUGIN_TRUST_FILE
    else:
        path = pathlib.Path(source).expanduser()
    _invalid_sig, serialization, Ed25519PublicKey = _ed25519_types()
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise PluginError(f"trusted plugin signing keys are unavailable: {path}", 500, "plugin_trust_unavailable") from exc
    except (ValueError, UnicodeError) as exc:
        raise PluginError("trusted plugin signing key bundle is not valid JSON", 500, "invalid_plugin_trust_config") from exc
    if not isinstance(payload, dict) or payload.get("version") != PLUGIN_TRUST_VERSION:
        raise PluginError("trusted plugin signing key bundle has an unsupported format", 500, "invalid_plugin_trust_config")
    raw_keys = payload.get("keys")
    if not isinstance(raw_keys, list) or not raw_keys or len(raw_keys) > MAX_TRUSTED_KEYS:
        raise PluginError("trusted plugin signing key bundle must contain 1 to 32 keys", 500, "invalid_plugin_trust_config")
    keys: list[Any] = []
    seen: set[str] = set()
    for item in raw_keys:
        if not isinstance(item, dict):
            raise PluginError("trusted plugin signing key entry is invalid", 500, "invalid_plugin_trust_config")
        key_id, algorithm, encoded = item.get("id"), item.get("algorithm"), item.get("publicKey")
        if not isinstance(key_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", key_id) or key_id in seen:
            raise PluginError("trusted plugin signing key id is invalid or duplicated", 500, "invalid_plugin_trust_config")
        if not isinstance(algorithm, str) or algorithm.casefold() != PLUGIN_SIGNATURE_SCHEME.casefold():
            raise PluginError(f"trusted plugin key {key_id} must use {PLUGIN_SIGNATURE_SCHEME}", 500, "invalid_plugin_trust_config")
        if not isinstance(encoded, str) or len(encoded) > 256:
            raise PluginError(f"trusted plugin key {key_id} has an invalid publicKey", 500, "invalid_plugin_trust_config")
        try:
            der = base64.b64decode(encoded, validate=True)
            public_key = serialization.load_der_public_key(der)
        except Exception as exc:
            raise PluginError(f"trusted plugin key {key_id} is not a valid public key", 500, "invalid_plugin_trust_config") from exc
        if not isinstance(public_key, Ed25519PublicKey):
            raise PluginError(f"trusted plugin key {key_id} is not an Ed25519 public key", 500, "invalid_plugin_trust_config")
        seen.add(key_id)
        keys.append(public_key)
    return tuple(keys)


def _resolve_trusted_plugin_keys(trusted_keys: Any) -> tuple[Any, ...]:
    if trusted_keys is None:
        return load_trusted_plugin_keys()
    if isinstance(trusted_keys, (str, os.PathLike)):
        return load_trusted_plugin_keys(trusted_keys)
    _invalid_sig, _serialization, Ed25519PublicKey = _ed25519_types()
    try:
        keys = tuple(trusted_keys)
    except TypeError as exc:
        raise PluginError("trusted plugin keys must be a bundle path or Ed25519 public keys", 500, "invalid_plugin_trust_config") from exc
    if not keys or any(not isinstance(key, Ed25519PublicKey) for key in keys):
        raise PluginError("trusted plugin keys must be non-empty Ed25519 public keys", 500, "invalid_plugin_trust_config")
    return keys


def verify_manifest_signature(manifest: dict[str, Any], trusted_keys: Any = None) -> None:
    """Require a valid publisher signature from the supplied or configured trusted keys."""
    normalized = _validate_manifest(manifest)
    encoded = normalized.get("signature")
    if encoded is None:
        raise PluginError("plugin package is unsigned; a trusted publisher signature is required", 400, "signature_required")
    try:
        signature = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise PluginError("plugin package has an invalid publisher signature encoding", 400, "invalid_signature") from exc
    if len(signature) != PLUGIN_SIGNATURE_BYTES:
        raise PluginError("plugin package has an invalid publisher signature length", 400, "invalid_signature")
    payload = plugin_manifest_signature_payload(normalized)
    InvalidSignature, _serialization, _Ed25519PublicKey = _ed25519_types()
    for public_key in _resolve_trusted_plugin_keys(trusted_keys):
        try:
            public_key.verify(signature, payload)
            return
        except InvalidSignature:
            continue
    raise PluginError("plugin package signature is invalid or not from a trusted publisher key", 400, "untrusted_signature")


def _read_zip_member(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int) -> bytes:
    if info.file_size > limit:
        raise PluginError("archive entry exceeds size limit", 413, "package_too_large")
    with zf.open(info) as handle:
        data = handle.read(limit + 1)
        if len(data) > limit:
            raise PluginError("archive entry exceeds size limit", 413, "package_too_large")
        if handle.read(1):
            raise PluginError("archive entry exceeds declared size", 400, "invalid_zip")
    return data


def _read_zip_manifest(zf: zipfile.ZipFile) -> tuple[dict[str, Any], bytes]:
    try:
        info = zf.getinfo("plugin.json")
    except KeyError:
        raise PluginError("package is missing plugin.json", 400, "invalid_manifest")
    if info.is_dir():
        raise PluginError("plugin.json must be a file", 400, "invalid_manifest")
    raw = _read_zip_member(zf, info, MAX_MANIFEST_BYTES)
    try:
        decoded = json.loads(raw.decode("utf-8-sig"))
    except Exception as exc:
        raise PluginError(f"plugin.json is not valid JSON: {exc}", 400, "invalid_manifest")
    return _validate_manifest(decoded), raw


@dataclass(frozen=True)
class Package:
    raw: bytes
    sha256: str
    manifest: dict[str, Any]
    manifest_bytes: bytes
    files: dict[str, bytes]


def validate_package(raw: bytes, *, trusted_keys: Any = None) -> Package:
    """Validate a publisher-signed plugin zip completely in memory before anything touches disk.

    ``trusted_keys`` may be a trust-bundle path or an iterable of loaded Ed25519 public keys. When
    omitted, the LIN_TAVERN_PLUGIN_TRUSTED_KEYS file or built-in official trust bundle is used.
    Per-file integrity hashes are checked and the signature must verify against a trusted key.
    """
    if not isinstance(raw, (bytes, bytearray)):
        raise PluginError("package must be bytes", 400, "invalid_package")
    raw = bytes(raw)
    if not raw:
        raise PluginError("package is empty", 400, "invalid_zip")
    if len(raw) > MAX_PACKAGE_BYTES:
        raise PluginError("package exceeds the 40 MB limit", 413, "package_too_large")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            infos = zf.infolist()
            if len(infos) > MAX_PACKAGE_ENTRIES:
                raise PluginError("package contains too many entries", 400, "too_many_entries")
            seen: set[str] = set()
            file_infos: dict[str, zipfile.ZipInfo] = {}
            declared_total = 0
            for info in infos:
                name = info.filename
                is_dir = name.endswith("/")
                rel = _safe_rel_path(name[:-1] if is_dir else name)
                mode = (info.external_attr >> 16) & 0xFFFF
                if stat.S_ISLNK(mode):
                    raise PluginError(f"symlink entries are not allowed: {rel}", 400, "invalid_path")
                if info.flag_bits & 0x1:
                    raise PluginError("encrypted zip entries are not supported", 400, "invalid_zip")
                key = rel.casefold()
                if key in seen:
                    raise PluginError(f"duplicate archive entry: {rel}", 400, "invalid_path")
                seen.add(key)
                if is_dir:
                    if mode and stat.S_IFMT(mode) not in (0, stat.S_IFDIR):
                        raise PluginError(f"unsupported directory entry: {rel}", 400, "invalid_path")
                    continue
                if mode and stat.S_IFMT(mode) not in (0, stat.S_IFREG):
                    raise PluginError(f"unsupported file type in archive: {rel}", 400, "invalid_path")
                if info.file_size > MAX_SINGLE_FILE_BYTES:
                    raise PluginError(f"archive entry too large: {rel}", 413, "package_too_large")
                declared_total += info.file_size
                if declared_total > MAX_UNCOMPRESSED_BYTES:
                    raise PluginError("package expands beyond the size limit", 413, "package_too_large")
                file_infos[rel] = info
            if "plugin.json" not in file_infos:
                raise PluginError("package is missing plugin.json at its root", 400, "invalid_manifest")
            manifest, manifest_bytes = _read_zip_manifest(zf)
            verify_manifest_signature(manifest, trusted_keys)
            manifest_paths = {entry["path"] for entry in manifest["files"]}
            archive_paths = set(file_infos) - {"plugin.json"}
            missing = sorted(archive_paths - manifest_paths)
            if missing:
                raise PluginError(f"archive file is not covered by manifest hashes: {missing[0]}", 400, "unlisted_file")
            absent = sorted(manifest_paths - archive_paths)
            if absent:
                raise PluginError(f"manifest lists a file missing from the archive: {absent[0]}", 400, "missing_file")
            files: dict[str, bytes] = {}
            actual_total = 0
            for entry in manifest["files"]:
                rel = entry["path"]
                data = _read_zip_member(zf, file_infos[rel], MAX_SINGLE_FILE_BYTES)
                actual_total += len(data)
                if actual_total > MAX_UNCOMPRESSED_BYTES:
                    raise PluginError("package expands beyond the size limit", 413, "package_too_large")
                if entry.get("size") is not None and entry["size"] != len(data):
                    raise PluginError(f"size mismatch for {rel}", 400, "checksum_mismatch")
                digest = hashlib.sha256(data).hexdigest()
                if not hmac.compare_digest(digest, entry["sha256"]):
                    raise PluginError(f"checksum mismatch for {rel}", 400, "checksum_mismatch")
                files[rel] = data
            return Package(raw=raw, sha256=hashlib.sha256(raw).hexdigest(), manifest=manifest, manifest_bytes=manifest_bytes, files=files)
    except PluginError:
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, RuntimeError, OSError, EOFError, ValueError) as exc:
        raise PluginError(f"invalid plugin package: {exc}", 400, "invalid_zip")


def _extract_package(package: Package, target_dir: pathlib.Path) -> None:
    if not target_dir.is_dir():
        raise PluginError("staging directory is missing", 500, "install_failed")
    for rel, data in package.files.items():
        dest = target_dir.joinpath(*rel.split("/"))
        dest.parent.mkdir(parents=True, exist_ok=True)
        with open(dest, "xb") as handle:
            handle.write(data)
    with open(target_dir / "plugin.json", "xb") as handle:
        handle.write(package.manifest_bytes)


def decode_base64_package(encoded: Any) -> bytes:
    if not isinstance(encoded, str):
        raise PluginError("packageBase64 must be a string", 400, "invalid_base64")
    text = encoded.strip()
    if text.startswith("data:"):
        comma = text.find(",")
        if comma < 0:
            raise PluginError("invalid base64 package", 400, "invalid_base64")
        text = text[comma + 1:]
    text = re.sub(r"\s+", "", text)
    if not text:
        raise PluginError("packageBase64 is empty", 400, "invalid_base64")
    if len(text) > ((MAX_PACKAGE_BYTES + 2) // 3) * 4 + 8:
        raise PluginError("package exceeds the 40 MB limit", 413, "package_too_large")
    try:
        raw = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        raise PluginError("invalid base64 package", 400, "invalid_base64")
    if len(raw) > MAX_PACKAGE_BYTES:
        raise PluginError("package exceeds the 40 MB limit", 413, "package_too_large")
    return raw


def _version_key(version: str) -> tuple[Any, ...]:
    main = version.split("-", 1)[0].split("+", 1)[0]
    try:
        numbers = tuple(int(part) for part in main.split("."))
    except ValueError:
        numbers = (0,)
    return (numbers, 0 if "-" in version else 1, version)


class PluginManager:
    def __init__(self, *, data_dir: str | pathlib.Path | None = None, plugins_dir: str | pathlib.Path | None = None,
                 package_dir: str | pathlib.Path | None = None, main_module: Any = None, server: Any = None, repo: Any = None,
                 start_maintenance: bool = True, trusted_keys: Any = None):
        self._lock = threading.RLock()
        self._trusted_keys = trusted_keys
        self.start_maintenance = bool(start_maintenance)
        if plugins_dir is None:
            env_plugins = os.environ.get("LIN_TAVERN_PLUGINS_DIR")
            if env_plugins:
                plugins_dir = env_plugins
            else:
                base = data_dir or os.environ.get("LIN_TAVERN_DATA_DIR") or (ROOT / "data")
                plugins_dir = pathlib.Path(base) / "plugins"
        self.plugins_dir = pathlib.Path(plugins_dir).expanduser().resolve()
        if package_dir is None:
            package_dir = os.environ.get("LIN_TAVERN_PLUGIN_PACKAGE_DIR") or (pathlib.Path.cwd() / "plugin-packages")
        self.package_dir = pathlib.Path(package_dir).expanduser().resolve()
        self.main_module = main_module
        self.server = server
        self.repo = repo
        self._records: dict[str, dict[str, Any]] = {}
        self._errors: dict[str, str] = {}
        self._stage_service: Any = None
        self._active_backend_path: str | None = None
        self._catalog_cache: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
        self.protocol_version: str | None = None
        self._load_registry()

    # ---------- registry ----------
    @property
    def registry_path(self) -> pathlib.Path:
        return self.plugins_dir / "registry.json"

    def _load_registry(self) -> None:
        self._records = {}
        path = self.registry_path
        if not path.is_file():
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            _log(f"plugin registry is unreadable; starting with no plugins installed: {exc}")
            return
        raw_plugins = data.get("plugins") if isinstance(data, dict) else None
        candidates: list[Any] = []
        if isinstance(raw_plugins, dict):
            for key, rec in raw_plugins.items():
                if isinstance(rec, dict):
                    merged = dict(rec)
                    merged.setdefault("id", key)
                    candidates.append(merged)
        elif isinstance(raw_plugins, list):
            candidates = raw_plugins
        elif isinstance(raw_plugins, dict):
            candidates = []
        for rec in candidates:
            if not isinstance(rec, dict):
                continue
            pid, version = rec.get("id"), rec.get("version")
            sha, installed_at = rec.get("sha256"), rec.get("installedAt")
            enabled = rec.get("enabled")
            if not isinstance(pid, str) or not _ID_RE.fullmatch(pid):
                continue
            if not isinstance(version, str) or not _VERSION_RE.fullmatch(version) or len(version) > 64:
                continue
            if not isinstance(sha, str) or not _SHA_RE.fullmatch(sha.lower()):
                continue
            if not isinstance(installed_at, str) or not isinstance(enabled, bool):
                continue
            self._records[pid] = {
                "id": pid, "version": version, "enabled": enabled, "installedAt": installed_at, "sha256": sha.lower(),
            }

    def _persist_registry(self) -> None:
        self.plugins_dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": REGISTRY_VERSION,
            "plugins": {pid: dict(rec) for pid, rec in sorted(self._records.items())},
        }
        tmp = self.plugins_dir / f".registry-{uuid.uuid4().hex}.tmp"
        try:
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp, self.registry_path)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass

    def _installed_dir(self, pid: str, version: str) -> pathlib.Path:
        if not _ID_RE.fullmatch(pid or "") or not _VERSION_RE.fullmatch(version or ""):
            raise PluginError("invalid installed plugin record", 500, "invalid_registry")
        return self.plugins_dir / pid / version

    def _load_installed(self, record: dict[str, Any]) -> tuple[dict[str, Any], pathlib.Path] | None:
        try:
            pid, version = str(record.get("id")), str(record.get("version"))
            install_dir = self._installed_dir(pid, version)
            manifest_path = install_dir / "plugin.json"
            if not manifest_path.is_file():
                return None
            manifest = _validate_manifest(json.loads(manifest_path.read_text(encoding="utf-8-sig")))
        except Exception:
            return None
        if manifest["id"] != pid or manifest["version"] != version:
            return None
        return manifest, install_dir

    def _verify_installed_files(self, manifest: dict[str, Any], install_dir: pathlib.Path) -> None:
        root = install_dir.resolve()
        for entry in manifest["files"]:
            target = root.joinpath(*entry["path"].split("/")).resolve()
            try:
                target.relative_to(root)
            except ValueError:
                raise PluginError("installed plugin contains an unsafe path", 500, "plugin_corrupted")
            if not target.is_file():
                raise PluginError(f"installed plugin file is missing: {entry['path']}", 500, "plugin_corrupted")
            data = target.read_bytes()
            if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                raise PluginError(f"installed plugin file failed its checksum: {entry['path']}", 500, "plugin_corrupted")

    def _remove_tree(self, path: pathlib.Path) -> None:
        root = self.plugins_dir.resolve()
        resolved = path.resolve()
        if resolved == root or root not in resolved.parents:
            raise PluginError("refusing to remove a path outside the plugins directory", 500, "install_failed")
        if resolved.exists():
            shutil.rmtree(resolved)

    def _reconcile_records_locked(self) -> bool:
        changed = False
        for pid, rec in list(self._records.items()):
            if self._load_installed(rec) is None:
                _log(f"plugin '{pid}' is recorded as installed but its files are missing or invalid; dropping the record")
                self._records.pop(pid, None)
                self._errors.pop(pid, None)
                changed = True
        return changed

    # ---------- runtime lifecycle ----------
    def _publish_stage(self, service: Any) -> None:
        if self.main_module is not None:
            try:
                setattr(self.main_module, "STAGE", service)
            except Exception:
                pass
        if self.server is not None:
            try:
                setattr(self.server, "stage", service)
            except Exception:
                pass

    def _purge_stage_modules(self) -> None:
        # Some ST-era helpers and tests imported the plugin under top-level `stage.*`; drop both namespaces.
        for name in [n for n in list(sys.modules) if n in ("stage", "backend.stage") or n.startswith(("stage.", "backend.stage."))]:
            sys.modules.pop(name, None)
        backend_pkg = sys.modules.get("backend")
        if backend_pkg is not None and hasattr(backend_pkg, "stage"):
            try:
                delattr(backend_pkg, "stage")
            except Exception:
                pass

    def _deactivate_stage_locked(self) -> None:
        service = self._stage_service
        if service is not None:
            try:
                service.shutdown()
            except Exception as exc:
                _log(f"stage shutdown raised: {exc}")
        self._stage_service = None
        self.protocol_version = None
        self._publish_stage(None)
        backend_pkg = sys.modules.get("backend")
        if self._active_backend_path and backend_pkg is not None:
            try:
                if self._active_backend_path in backend_pkg.__path__:
                    backend_pkg.__path__.remove(self._active_backend_path)
            except Exception:
                pass
        self._active_backend_path = None
        self._purge_stage_modules()

    def _activate_stage(self, record: dict[str, Any]) -> Any:
        loaded = self._load_installed(record)
        if loaded is None:
            raise PluginError("stage plugin files are missing or invalid", 500, "plugin_corrupted")
        manifest, install_dir = loaded
        backend = manifest.get("backend")
        if not backend:
            raise PluginError("stage plugin has no backend entry", 500, "plugin_corrupted")
        if self.repo is None:
            raise PluginError("stage plugin requires the core repository", 500, "plugin_activation_failed")
        self._verify_installed_files(manifest, install_dir)
        backend_root = (install_dir / backend["path"]).resolve()
        if not backend_root.is_dir():
            raise PluginError("stage plugin backend directory is missing", 500, "plugin_corrupted")
        self._deactivate_stage_locked()
        import backend as backend_pkg
        backend_root_text = str(backend_root)
        core_backend = os.path.normcase(os.path.realpath(str(pathlib.Path(__file__).resolve().parent)))
        # Drop any stale runtime roots left by prior managers before resolving plugin modules; otherwise Python may
        # import an older stage.service from a temp install instead of the verified candidate being activated.
        backend_pkg.__path__[:] = [entry for entry in backend_pkg.__path__ if os.path.normcase(os.path.realpath(str(entry))) == core_backend]
        backend_pkg.__path__.insert(0, backend_root_text)
        self._active_backend_path = backend_root_text
        service = None
        try:
            importlib.invalidate_caches()
            service_module = importlib.import_module("backend.stage.service")
            contracts_module = importlib.import_module("backend.stage.contracts")
            service_cls = getattr(service_module, backend["service"])
            service = service_cls(StageHost(self.repo))
            service.recover_on_startup()
            try:
                if self.start_maintenance and os.environ.get("LIN_TAVERN_STAGE_MAINTENANCE", "1") != "0":
                    service.start_maintenance(float(os.environ.get("LIN_TAVERN_STAGE_MAINTENANCE_INTERVAL", "15")))
            except Exception as exc:
                _log(f"stage maintenance worker failed to start: {exc}")
            self._stage_service = service
            self.protocol_version = getattr(contracts_module, "PROTOCOL_VERSION", None)
            self._publish_stage(service)
            return service
        except Exception:
            if service is not None:
                try:
                    service.shutdown()
                except Exception:
                    pass
            self._stage_service = None
            self.protocol_version = None
            self._publish_stage(None)
            try:
                if backend_root_text in backend_pkg.__path__:
                    backend_pkg.__path__.remove(backend_root_text)
            except Exception:
                pass
            self._active_backend_path = None
            self._purge_stage_modules()
            raise

    @property
    def stage_service(self) -> Any:
        return self._stage_service

    def stage_gate_state(self) -> str:
        with self._lock:
            rec = self._records.get(STAGE_PLUGIN_ID)
            if rec is None:
                return "not_installed"
            if not rec.get("enabled"):
                return "disabled"
            if self._stage_service is None:
                return "unavailable"
            return "enabled"

    def initialize(self) -> dict[str, Any]:
        with self._lock:
            changed = self._reconcile_records_locked()
            self._errors = {}
            for pid, rec in list(self._records.items()):
                if pid != STAGE_PLUGIN_ID or not rec.get("enabled"):
                    continue
                try:
                    self._activate_stage(rec)
                except Exception as exc:
                    _log(f"failed to activate plugin '{pid}': {exc}")
                    self._errors[pid] = str(exc)
                    rec["enabled"] = False
                    changed = True
            if changed:
                try:
                    self._persist_registry()
                except Exception as exc:
                    _log(f"failed to persist plugin registry: {exc}")
            return self._state_locked()

    def shutdown(self) -> None:
        """Stop runtime threads without changing the persisted enabled flags."""
        with self._lock:
            self._deactivate_stage_locked()

    # ---------- catalog ----------
    def _scan_catalog_locked(self) -> list[dict[str, Any]]:
        if not self.package_dir.is_dir():
            self._catalog_cache.clear()
            return []
        try:
            files = sorted(p for p in self.package_dir.iterdir() if p.is_file() and p.name.lower().endswith(".zip"))
        except OSError:
            return []
        best: dict[str, dict[str, Any]] = {}
        live: set[str] = set()
        for file in files:
            try:
                st = file.stat()
            except OSError:
                continue
            if st.st_size > MAX_PACKAGE_BYTES:
                continue
            key = str(file)
            live.add(key)
            sig = (st.st_mtime_ns, st.st_size)
            cached = self._catalog_cache.get(key)
            if cached and cached[0] == sig:
                meta = cached[1]
            else:
                try:
                    raw = file.read_bytes()
                    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
                        manifest, _ = _read_zip_manifest(zf)
                    meta = {
                        "id": manifest["id"], "name": manifest["name"], "description": manifest["description"],
                        "version": manifest["version"], "apiVersion": manifest["apiVersion"],
                        "file": file.name, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                        "capabilities": list(manifest["capabilities"]),
                    }
                except Exception:
                    continue
                self._catalog_cache[key] = (sig, meta)
            existing = best.get(meta["id"])
            if existing is None or _version_key(meta["version"]) > _version_key(existing["version"]):
                best[meta["id"]] = meta
        for key in list(self._catalog_cache):
            if key not in live:
                self._catalog_cache.pop(key, None)
        return [best[pid] for pid in sorted(best)]

    def _list_available_locked(self) -> list[dict[str, Any]]:
        available: list[dict[str, Any]] = []
        for meta in self._scan_catalog_locked():
            rec = self._records.get(meta["id"])
            installed_version = rec["version"] if rec is not None and self._load_installed(rec) is not None else None
            item = copy.deepcopy(meta)
            item["downloadUrl"] = f"/api/plugins/package/{meta['id']}"
            item["installed"] = installed_version is not None
            item["installedVersion"] = installed_version
            item["enabled"] = bool(rec.get("enabled")) if rec is not None and installed_version is not None else False
            item["updateAvailable"] = bool(installed_version is not None and installed_version != meta["version"])
            available.append(item)
        return available

    def download_package(self, pid: str) -> tuple[bytes, dict[str, Any]]:
        with self._lock:
            if not isinstance(pid, str) or not _ID_RE.fullmatch(pid):
                raise PluginError("plugin package not found", 404, "package_not_found")
            for entry in self._list_available_locked():
                if entry["id"] != pid:
                    continue
                path = self.package_dir / entry["file"]
                try:
                    raw = path.read_bytes()
                except OSError:
                    raise PluginError("plugin package file is unavailable", 404, "package_not_found")
                if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
                    raise PluginError("plugin package changed on disk; retry", 409, "package_changed")
                return raw, entry
            raise PluginError("plugin package not found", 404, "package_not_found")

    def install_from_catalog(self, pid: str) -> dict[str, Any]:
        raw, _ = self.download_package(pid)
        return self.install_package(raw)

    # ---------- state ----------
    def _item_for(self, pid: str) -> dict[str, Any] | None:
        rec = self._records.get(pid)
        if rec is None:
            return None
        loaded = self._load_installed(rec)
        if loaded is None:
            return None
        manifest, _ = loaded
        enabled = bool(rec.get("enabled"))
        item: dict[str, Any] = {
            "id": pid,
            "name": manifest["name"],
            "description": manifest["description"],
            "version": rec["version"],
            "apiVersion": manifest["apiVersion"],
            "enabled": enabled,
            "installed": True,
            "installedAt": rec["installedAt"],
            "packageSha256": rec["sha256"],
            "sha256": rec["sha256"],
            "capabilities": list(manifest["capabilities"]),
            "runtime": "active" if enabled and (pid != STAGE_PLUGIN_ID or self._stage_service is not None) else "inactive",
            "error": self._errors.get(pid),
        }
        frontend = manifest.get("frontend")
        if frontend:
            item["frontendUrl"] = f"/plugin-assets/{pid}/{frontend['entry']}"
        return item

    def _state_locked(self) -> dict[str, Any]:
        items = [self._item_for(pid) for pid in sorted(self._records)]
        return {"items": [item for item in items if item is not None], "available": self._list_available_locked()}

    def state(self) -> dict[str, Any]:
        with self._lock:
            return self._state_locked()

    def installed_record(self, pid: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self._records.get(pid)
            return copy.deepcopy(rec) if rec is not None else None

    # ---------- mutations ----------
    def install_package(self, raw: bytes) -> dict[str, Any]:
        package = validate_package(raw, trusted_keys=self._trusted_keys)
        manifest = package.manifest
        pid, version = manifest["id"], manifest["version"]
        with self._lock:
            self._reconcile_records_locked()
            old_rec = copy.deepcopy(self._records.get(pid))
            previous_records = copy.deepcopy(self._records)
            if pid == STAGE_PLUGIN_ID and self._stage_service is not None:
                self._deactivate_stage_locked()
            self.plugins_dir.mkdir(parents=True, exist_ok=True)
            staging = pathlib.Path(tempfile.mkdtemp(prefix=".staging-", dir=str(self.plugins_dir)))
            target_dir = self._installed_dir(pid, version)
            backup: pathlib.Path | None = None
            try:
                try:
                    _extract_package(package, staging)
                    target_dir.parent.mkdir(parents=True, exist_ok=True)
                    if target_dir.exists():
                        backup = target_dir.parent / f".backup-{uuid.uuid4().hex}"
                        os.replace(target_dir, backup)
                    os.replace(staging, target_dir)
                    staging = None
                except PluginError:
                    raise
                except Exception as exc:
                    raise PluginError(f"failed to install package files: {exc}", 500, "install_failed")
                record = {"id": pid, "version": version, "enabled": True, "installedAt": _now_iso(), "sha256": package.sha256}
                self._records[pid] = record
                self._errors.pop(pid, None)
                old_version_dir: pathlib.Path | None = None
                if old_rec is not None and old_rec.get("version") != version:
                    candidate = self._installed_dir(pid, old_rec["version"])
                    if candidate.exists():
                        old_version_dir = candidate
                try:
                    self._persist_registry()
                    if pid == STAGE_PLUGIN_ID:
                        self._activate_stage(record)
                except Exception as exc:
                    self._records = copy.deepcopy(previous_records)
                    self._errors.pop(pid, None)
                    try:
                        self._persist_registry()
                    except Exception as persist_exc:
                        _log(f"failed to roll back plugin registry: {persist_exc}")
                    try:
                        if pid == STAGE_PLUGIN_ID:
                            self._deactivate_stage_locked()
                        if target_dir.exists():
                            self._remove_tree(target_dir)
                        if backup is not None and backup.exists():
                            os.replace(backup, target_dir)
                            backup = None
                    except Exception as rollback_exc:
                        _log(f"failed to roll back plugin files: {rollback_exc}")
                    if old_rec is not None and old_rec.get("enabled") and pid == STAGE_PLUGIN_ID:
                        try:
                            self._activate_stage(old_rec)
                        except Exception as reactivate_exc:
                            _log(f"failed to reactivate previous stage plugin: {reactivate_exc}")
                    if isinstance(exc, PluginError):
                        raise
                    raise PluginError(f"plugin activation failed: {exc}", 500, "plugin_activation_failed")
                if backup is not None and backup.exists():
                    try:
                        self._remove_tree(backup)
                    except Exception as exc:
                        _log(f"failed to remove plugin backup: {exc}")
                    backup = None
                if old_version_dir is not None and old_version_dir.exists():
                    try:
                        self._remove_tree(old_version_dir)
                    except Exception as exc:
                        _log(f"failed to remove previous plugin version: {exc}")
            finally:
                if staging is not None and staging.exists():
                    shutil.rmtree(staging, ignore_errors=True)
            item = self._item_for(pid)
            result = {"ok": True, "plugin": item}
            result.update(self._state_locked())
            return result

    def enable(self, pid: str) -> dict[str, Any]:
        with self._lock:
            rec = self._records.get(pid)
            if rec is None or self._load_installed(rec) is None:
                raise PluginError("plugin_not_installed: plugin is not installed", 404, "plugin_not_installed", plugin=pid, pluginState="not_installed")
            if not (rec.get("enabled") and (pid != STAGE_PLUGIN_ID or self._stage_service is not None)):
                if pid == STAGE_PLUGIN_ID:
                    try:
                        self._activate_stage(rec)
                    except Exception as exc:
                        rec["enabled"] = False
                        self._errors[pid] = str(exc)
                        try:
                            self._persist_registry()
                        except Exception:
                            pass
                        if isinstance(exc, PluginError):
                            raise
                        raise PluginError(f"plugin activation failed: {exc}", 500, "plugin_activation_failed")
                rec["enabled"] = True
                self._errors.pop(pid, None)
                self._persist_registry()
            item = self._item_for(pid)
            result = {"ok": True, "plugin": item}
            result.update(self._state_locked())
            return result

    def disable(self, pid: str) -> dict[str, Any]:
        with self._lock:
            rec = self._records.get(pid)
            if rec is None or self._load_installed(rec) is None:
                raise PluginError("plugin_not_installed: plugin is not installed", 404, "plugin_not_installed", plugin=pid, pluginState="not_installed")
            if pid == STAGE_PLUGIN_ID and self._stage_service is not None:
                self._deactivate_stage_locked()
            rec["enabled"] = False
            self._persist_registry()
            item = self._item_for(pid)
            result = {"ok": True, "plugin": item}
            result.update(self._state_locked())
            return result

    def uninstall(self, pid: str) -> dict[str, Any]:
        with self._lock:
            rec = self._records.get(pid)
            if rec is None:
                raise PluginError("plugin_not_installed: plugin is not installed", 404, "plugin_not_installed", plugin=pid, pluginState="not_installed")
            if pid == STAGE_PLUGIN_ID and self._stage_service is not None:
                self._deactivate_stage_locked()
            id_dir = self.plugins_dir / pid
            try:
                if id_dir.exists():
                    self._remove_tree(id_dir)
            except PluginError:
                raise
            except Exception as exc:
                raise PluginError(f"failed to remove plugin files: {exc}", 500, "uninstall_failed")
            self._records.pop(pid, None)
            self._errors.pop(pid, None)
            self._persist_registry()
            result: dict[str, Any] = {"ok": True, "dataPreserved": True, "plugin": {"id": pid, "enabled": False, "installed": False}}
            result.update(self._state_locked())
            return result

    # ---------- static frontend assets ----------
    def read_asset(self, asset_path: str) -> tuple[bytes, str] | None:
        if not isinstance(asset_path, str):
            return None
        pid, sep, rel = asset_path.partition("/")
        if not sep or not _ID_RE.fullmatch(pid):
            return None
        with self._lock:
            rec = self._records.get(pid)
            if rec is None:
                raise PluginError("plugin_not_installed: plugin is not installed", 404, "plugin_not_installed", plugin=pid, pluginState="not_installed")
            loaded = self._load_installed(rec)
            if loaded is None:
                raise PluginError("plugin_not_installed: plugin is not installed", 404, "plugin_not_installed", plugin=pid, pluginState="not_installed")
            if not rec.get("enabled"):
                raise PluginError("plugin_not_installed: plugin is disabled", 503, "plugin_not_installed", plugin=pid, pluginState="disabled")
            manifest, install_dir = loaded
            frontend = manifest.get("frontend")
            if not frontend:
                return None
            try:
                rel = _safe_rel_path(rel) if rel != "" else frontend["entry"]
            except PluginError:
                return None
            root = (install_dir / frontend["path"]).resolve()
            target = root.joinpath(*rel.split("/")).resolve()
            try:
                target.relative_to(root)
            except ValueError:
                return None
            if not target.is_file():
                return None
            try:
                data = target.read_bytes()
            except OSError:
                return None
            ctype = _CONTENT_TYPES.get(target.suffix.lower(), "application/octet-stream")
            return data, ctype


def _cli(argv: list[str] | None = None) -> int:
    """Offline admin CLI: persist install/enable/disable state without leaving workers running."""
    import argparse

    parser = argparse.ArgumentParser(prog="python -m backend.plugins", description="ITavern offline plugin installer/manager (run while the service is stopped or restart it afterwards).")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(target: argparse.ArgumentParser) -> None:
        target.add_argument("--data-dir", default=os.environ.get("LIN_TAVERN_DATA_DIR") or str(ROOT / "data"), help="ITavern data directory (plugins default to <data-dir>/plugins)")
        target.add_argument("--plugins-dir", default=os.environ.get("LIN_TAVERN_PLUGINS_DIR") or None, help="override the installed plugins directory")
        target.add_argument("--package-dir", default=os.environ.get("LIN_TAVERN_PLUGIN_PACKAGE_DIR") or None, help="override the catalog directory (default ./plugin-packages)")

    p_install = sub.add_parser("install", help="verify the publisher signature, then install and enable a plugin package; accepts a zip path or a catalog plugin id")
    p_install.add_argument("package")
    add_common(p_install)
    p_status = sub.add_parser("status", help="print installed plugins and available catalog packages")
    add_common(p_status)
    for name, help_text in (("enable", "enable an installed plugin"), ("disable", "disable a plugin (files and data are kept)"), ("uninstall", "remove an installed plugin's files (data is preserved)")):
        p = sub.add_parser(name, help=help_text)
        p.add_argument("id")
        add_common(p)
    args = parser.parse_args(argv)

    manager: PluginManager | None = None
    try:
        raw: bytes | None = None
        if args.command == "install":
            candidate = pathlib.Path(args.package).expanduser()
            if candidate.is_file():
                if candidate.stat().st_size > MAX_PACKAGE_BYTES:
                    raise PluginError("package exceeds the 40 MB limit", 413, "package_too_large")
                raw = candidate.read_bytes()
            elif not _ID_RE.fullmatch(args.package):
                raise PluginError(f"package file not found: {args.package}", 404, "package_not_found")
        repo = None
        if args.command in ("install", "enable"):
            from backend.database.repo import Repo
            repo = Repo(args.data_dir)
            repo.init()
        manager = PluginManager(data_dir=args.data_dir, plugins_dir=args.plugins_dir, package_dir=args.package_dir, repo=repo, start_maintenance=False)
        if args.command == "install":
            result = manager.install_package(raw) if raw is not None else manager.install_from_catalog(args.package)
        elif args.command == "status":
            result = manager.state()
        elif args.command == "enable":
            result = manager.enable(args.id)
        elif args.command == "disable":
            result = manager.disable(args.id)
        elif args.command == "uninstall":
            result = manager.uninstall(args.id)
        else:
            parser.error(f"unknown command: {args.command}")
            return 2
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except PluginError as exc:
        sys.stderr.write(f"[itavern] {exc.code}: {exc.message}\n")
        return 1
    except Exception as exc:
        sys.stderr.write(f"[itavern] plugin command failed: {exc}\n")
        return 1
    finally:
        if manager is not None:
            manager.shutdown()


if __name__ == "__main__":
    raise SystemExit(_cli())
