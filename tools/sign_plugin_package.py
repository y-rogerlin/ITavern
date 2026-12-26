#!/usr/bin/env python3
"""Ed25519 publisher-signing helpers for native ITavern plugin packages.

Generate a release key pair (writer refuses to overwrite either file):
    python tools/sign_plugin_package.py keygen --public-key backend/plugin-trust.json

Sign while packaging by pointing LIN_TAVERN_PLUGIN_SIGNING_KEY at the private key:
    python tools/package_stage_plugin.py --output plugin-packages/stage-2.0.1.itavern-plugin.zip

The private key is PKCS#8 PEM and never belongs in this repository. The public trust bundle is
JSON: {"version": 1, "keys": [{"id": ..., "algorithm": "Ed25519", "publicKey": <base64 SPKI DER>}]}.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import pathlib
import sys
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_PRIVATE_KEY_PATH = pathlib.Path.home() / ".itavern-release" / "official-stage-ed25519.pem"
DEFAULT_KEY_ID = "official-2026-12"
SIGNING_KEY_ENV = "LIN_TAVERN_PLUGIN_SIGNING_KEY"
TRUST_BUNDLE_VERSION = 1
ALGORITHM = "Ed25519"


class SigningError(Exception):
    pass


def _crypto():
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
    except Exception as exc:
        raise SigningError("Ed25519 signing requires the cryptography package") from exc
    return serialization, Ed25519PrivateKey, Ed25519PublicKey


def _write_new_file(path: pathlib.Path, data: bytes, mode: int) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd = os.open(str(path), flags, mode)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
    finally:
        os.close(fd)
    os.chmod(path, mode)


def generate_keypair(private_key_path: str | os.PathLike[str] = DEFAULT_PRIVATE_KEY_PATH,
                     public_key_path: str | os.PathLike[str] = "backend/plugin-trust.json",
                     key_id: str = DEFAULT_KEY_ID) -> dict[str, str]:
    """Create a new Ed25519 release key pair without overwriting existing files."""
    serialization, Ed25519PrivateKey, _Ed25519PublicKey = _crypto()
    private_path = pathlib.Path(private_key_path).expanduser()
    public_path = pathlib.Path(public_key_path).expanduser()
    if not isinstance(key_id, str) or not key_id or len(key_id) > 64 or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-" for ch in key_id) or key_id[0] in "._-":
        raise SigningError("key id must start with a letter or digit and contain only letters, digits, '.', '_' or '-'")
    if os.path.abspath(private_path) == os.path.abspath(public_path):
        raise SigningError("private and public key paths must be different")
    existing = [str(path) for path in (private_path, public_path) if os.path.lexists(path)]
    if existing:
        raise SigningError("refusing to overwrite existing key file: " + ", ".join(existing))

    private_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    public_path.parent.mkdir(parents=True, exist_ok=True)
    key = Ed25519PrivateKey.generate()
    private_pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_der = key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    bundle = {
        "version": TRUST_BUNDLE_VERSION,
        "keys": [{"id": key_id, "algorithm": ALGORITHM, "publicKey": base64.b64encode(public_der).decode("ascii")}],
    }
    public_bytes = (json.dumps(bundle, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    created_private = False
    try:
        _write_new_file(private_path, private_pem, 0o600)
        created_private = True
        _write_new_file(public_path, public_bytes, 0o644)
    except FileExistsError as exc:
        if created_private:
            private_path.unlink(missing_ok=True)
        raise SigningError("refusing to overwrite existing key file") from exc
    except Exception:
        if created_private:
            private_path.unlink(missing_ok=True)
        raise
    return {
        "keyId": key_id,
        "algorithm": ALGORITHM,
        "privateKey": str(private_path),
        "publicKey": str(public_path),
        "publicKeySha256": hashlib.sha256(public_der).hexdigest(),
    }


def load_signing_key(path: str | os.PathLike[str] | None = None) -> Any:
    """Load an unencrypted PKCS#8 Ed25519 private key from a path or the signing env variable."""
    if path is None:
        configured = os.environ.get(SIGNING_KEY_ENV, "").strip()
        if not configured:
            raise SigningError(f"{SIGNING_KEY_ENV} is not set; provide a release signing key or explicitly allow an unsigned development package")
        path = configured
    serialization, Ed25519PrivateKey, _Ed25519PublicKey = _crypto()
    key_path = pathlib.Path(path).expanduser()
    try:
        data = key_path.read_bytes()
    except OSError as exc:
        raise SigningError(f"cannot read signing key file: {key_path}") from exc
    try:
        key = serialization.load_pem_private_key(data, password=None)
    except Exception as exc:
        raise SigningError("signing key must be an unencrypted PKCS#8 PEM Ed25519 private key") from exc
    if not isinstance(key, Ed25519PrivateKey):
        raise SigningError("signing key is not an Ed25519 private key")
    return key


def resolve_signing_key(signing_key: str | os.PathLike[str] | Any | None = None) -> Any:
    if signing_key is not None and not isinstance(signing_key, (str, os.PathLike)):
        _serialization, Ed25519PrivateKey, _Ed25519PublicKey = _crypto()
        if isinstance(signing_key, Ed25519PrivateKey):
            return signing_key
        raise SigningError("signing key must be an Ed25519 private key or a key file path")
    return load_signing_key(signing_key)


def sign_plugin_manifest(manifest: dict[str, Any], signing_key: Any) -> dict[str, Any]:
    """Return a normalized manifest carrying an Ed25519 signature over all signed fields."""
    from backend.plugins import normalize_plugin_manifest, plugin_manifest_signature_payload

    key = resolve_signing_key(signing_key)
    normalized = normalize_plugin_manifest(manifest)
    signature = key.sign(plugin_manifest_signature_payload(normalized))
    signed = dict(normalized)
    signed["signature"] = base64.b64encode(signature).decode("ascii")
    return signed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ITavern native plugin publisher signing utilities (Ed25519).")
    sub = parser.add_subparsers(dest="command", required=True)
    keygen = sub.add_parser("keygen", help="generate an Ed25519 release key pair; existing files are never overwritten")
    keygen.add_argument("--private-key", default=str(DEFAULT_PRIVATE_KEY_PATH), help="private PKCS#8 PEM output (default: ~/.itavern-release/official-stage-ed25519.pem)")
    keygen.add_argument("--public-key", required=True, help="public trust bundle JSON output, e.g. backend/plugin-trust.json")
    keygen.add_argument("--key-id", default=DEFAULT_KEY_ID, help=f"trusted key identifier (default: {DEFAULT_KEY_ID})")
    args = parser.parse_args(argv)
    try:
        if args.command == "keygen":
            info = generate_keypair(args.private_key, args.public_key, args.key_id)
        else:
            parser.error(f"unknown command: {args.command}")
            return 2
    except (SigningError, OSError, ValueError) as exc:
        sys.stderr.write(f"sign_plugin_package: {exc}\n")
        return 2
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
