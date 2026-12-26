"""Encryption at rest for ITavern credentials (AES-256-GCM, per-field authenticated AAD).

Master key resolution order:
  1. ``LIN_TAVERN_MASTER_KEY`` (32 bytes; base64, url-base64 or hex; optional ``base64:`` / ``hex:`` prefix)
  2. ``LIN_TAVERN_MASTER_KEY_FILE`` (must exist; never auto-created)
  3. ``<data_dir.parent>/.secrets/master.key`` (auto-generated with mode 0600 on first use)

Ciphertext tokens are ``enc:v1:<urlsafe-b64(nonce | ciphertext | tag)>``. The field context
(for example ``providers:<id>:api_key``) is bound as AAD, so a token cannot be moved between
fields or rows. Key material is never logged and never included in error messages.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import os
import re
import stat
import threading
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ENV_MASTER_KEY = "LIN_TAVERN_MASTER_KEY"
ENV_MASTER_KEY_FILE = "LIN_TAVERN_MASTER_KEY_FILE"
TOKEN_PREFIX = "enc:v1:"
KEY_BYTES = 32
NONCE_BYTES = 12
TAG_BYTES = 16
_AAD_PREFIX = "itavern:enc:v1:"
_CANONICAL_PREFIX = "base64:"
_SECRETS_DIRNAME = ".secrets"
_KEY_FILENAME = "master.key"
_ROOT = Path(__file__).resolve().parent.parent

_CACHE: dict[tuple, bytes] = {}
_CACHE_LOCK = threading.Lock()


class SecretError(ValueError):
    """Safe encryption/key failure. Messages never contain key material, plaintext or ciphertext."""


def _default_data_dir() -> Path:
    return Path(os.environ.get("LIN_TAVERN_DATA_DIR") or (_ROOT / "data"))


def default_key_path(data_dir: Path | str | None = None) -> Path:
    base = Path(data_dir) if data_dir else _default_data_dir()
    return base.expanduser().resolve().parent / _SECRETS_DIRNAME / _KEY_FILENAME


def clear_key_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def _cached(cache_key: tuple, loader):
    with _CACHE_LOCK:
        hit = _CACHE.get(cache_key)
    if hit is not None:
        return hit
    value = loader()
    with _CACHE_LOCK:
        if len(_CACHE) > 64:
            _CACHE.clear()
        _CACHE[cache_key] = value
    return value


def _b64decode_key(text: str) -> bytes:
    compact = re.sub(r"\s+", "", text)
    if not compact:
        raise SecretError("主密钥为空。")
    padded = compact + "=" * (-len(compact) % 4)
    try:
        return base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError, UnicodeEncodeError):
        raise SecretError("主密钥不是有效的 base64 / url-safe base64 编码。") from None


def parse_master_key(value: str | bytes | bytearray) -> bytes:
    """Decode 32-byte key material from text (base64/url-base64/hex) or raw bytes."""
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if len(raw) == KEY_BYTES:
            return raw
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            raise SecretError(f"主密钥必须恰好为 {KEY_BYTES} 字节（当前 {len(raw)} 字节）。") from None
    else:
        text = str(value or "")
    text = text.lstrip("\ufeff").strip()
    if not text:
        raise SecretError("主密钥为空。")
    low = text.lower()
    if low.startswith("hex:"):
        hex_text = re.sub(r"\s+", "", text[4:])
        if not re.fullmatch(r"[0-9a-fA-F]+", hex_text or ""):
            raise SecretError("主密钥不是有效的十六进制编码。")
        material = bytes.fromhex(hex_text)
    elif low.startswith("base64:"):
        material = _b64decode_key(text[7:])
    elif re.fullmatch(r"[0-9a-fA-F]{64}", text):
        material = bytes.fromhex(text)
    else:
        material = _b64decode_key(text)
    if len(material) != KEY_BYTES:
        raise SecretError(f"主密钥必须解码为恰好 {KEY_BYTES} 字节（当前 {len(material)} 字节）。")
    return material


def fingerprint_key(material: bytes) -> str:
    digest = hashlib.sha256(b"itavern-master-key-fingerprint-v1\x00" + bytes(material)).hexdigest()
    return digest[:16]


def key_fingerprint(data_dir: Path | str | bytes | None = None, *, key: str | bytes | None = None, create: bool = False) -> str:
    if key is None and isinstance(data_dir, (bytes, bytearray)):
        key, data_dir = data_dir, None
    material = parse_master_key(key) if key is not None else SecretBox(data_dir, create=create)._key
    return fingerprint_key(material)


def _chmod_private(path: Path, mode: int) -> None:
    if os.name != "posix":
        return
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def _private_dir(directory: Path) -> None:
    """Create missing directories privately; never chmod an existing user directory."""
    directory = directory.expanduser()
    missing: list[Path] = []
    cursor = directory
    while not cursor.exists():
        missing.append(cursor)
        if cursor.parent == cursor:
            break
        cursor = cursor.parent
    for item in reversed(missing):
        item.mkdir(mode=0o700, exist_ok=True)
        _chmod_private(item, 0o700)
    if directory.name == _SECRETS_DIRNAME and directory.is_dir():
        _chmod_private(directory, 0o700)


def _encode_key_file(material: bytes) -> bytes:
    return (_CANONICAL_PREFIX + base64.urlsafe_b64encode(bytes(material)).decode("ascii") + "\n").encode("ascii")


def atomic_write_private(path: Path | str, data: bytes, *, overwrite: bool = False) -> Path:
    """Write a private file atomically; refuse to clobber an existing file unless ``overwrite``."""
    target = Path(path).expanduser()
    if target.exists() and target.is_dir():
        raise SecretError(f"目标路径是目录：{target}")
    _private_dir(target.parent)
    if not overwrite and target.exists():
        raise FileExistsError(f"文件已存在：{target}")
    tmp = target.parent / f".{target.name}.{os.urandom(8).hex()}.tmp"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        _chmod_private(tmp, 0o600)
        if overwrite:
            os.replace(str(tmp), str(target))
        else:
            try:
                os.link(str(tmp), str(target))
            except FileExistsError:
                raise
            except OSError:
                out_fd = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
                with os.fdopen(out_fd, "wb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
        _chmod_private(target, 0o600)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
    return target


def init_key_file(path: Path | str, *, material: bytes | None = None, overwrite: bool = False) -> tuple[bytes, Path]:
    """Create a key file (0600, parent .secrets dir 0700) holding fresh or supplied 32-byte material."""
    key = os.urandom(KEY_BYTES) if material is None else parse_master_key(material)
    target = atomic_write_private(path, _encode_key_file(key), overwrite=overwrite)
    return key, target


def read_master_key_file(path: Path | str) -> bytes:
    target = Path(path).expanduser()
    if not target.exists():
        raise SecretError(f"主密钥文件不存在：{target}")
    if not target.is_file():
        raise SecretError(f"主密钥路径不是文件：{target}")
    try:
        raw = target.read_bytes()
    except OSError as exc:
        raise SecretError(f"无法读取主密钥文件：{target}（{type(exc).__name__}）") from None
    try:
        text = raw.decode("utf-8")
        printable = all(ch.isprintable() or ch in "\r\n\t " for ch in text)
    except UnicodeDecodeError:
        printable = False
    if printable:
        return parse_master_key(text)
    if len(raw) == KEY_BYTES:
        return raw
    raise SecretError(f"主密钥文件内容无效（需要 32 字节原始密钥或 base64/hex 文本）：{target}")


def backup_key_file(source: Path | str, destination: Path | str, *, overwrite: bool = False) -> Path:
    """Copy a master key file to a new private backup file without exposing its contents."""
    src = Path(source).expanduser()
    material = read_master_key_file(src)
    out = atomic_write_private(Path(destination).expanduser(), _encode_key_file(material), overwrite=overwrite)
    if read_master_key_file(out) != material:
        raise SecretError("主密钥备份校验失败。")
    return out


def _file_identity(path: Path) -> tuple[str, int, int]:
    try:
        info = path.stat()
    except OSError:
        raise SecretError(f"主密钥文件不可用：{path}") from None
    if not stat.S_ISREG(info.st_mode):
        raise SecretError(f"主密钥路径不是普通文件：{path}")
    return str(path.resolve()), info.st_mtime_ns, info.st_size


def resolve_master_key(data_dir: Path | str | None = None, *, create: bool = True) -> tuple[bytes, str, Path | None]:
    env_value = os.environ.get(ENV_MASTER_KEY)
    if env_value is not None and env_value.strip():
        material = _cached(("env", env_value), lambda: parse_master_key(env_value))
        return material, "env", None
    env_file = os.environ.get(ENV_MASTER_KEY_FILE)
    if env_file is not None and env_file.strip():
        path = Path(env_file.strip()).expanduser()
        resolved, mtime, size = _file_identity(path)
        material = _cached(("file", resolved, mtime, size), lambda: read_master_key_file(path))
        return material, "env_file", path
    path = default_key_path(data_dir)
    if create and not path.exists():
        try:
            init_key_file(path)
        except FileExistsError:
            pass
    resolved, mtime, size = _file_identity(path)
    material = _cached(("file", resolved, mtime, size), lambda: read_master_key_file(path))
    return material, "default_file", path


def _aad(context: str) -> bytes:
    return (_AAD_PREFIX + str(context or "")).encode("utf-8")


def is_encrypted(value) -> bool:
    return isinstance(value, str) and value.startswith(TOKEN_PREFIX)


class SecretBox:
    """Bound to one data directory (or explicit key material) and its AES-256-GCM key."""

    def __init__(self, data_dir: Path | str | None = None, *, key: str | bytes | None = None, create: bool = True):
        if key is not None:
            material = bytes(key) if isinstance(key, (bytes, bytearray)) and len(key) == KEY_BYTES else parse_master_key(key)
            self._key = material
            self.source = "explicit"
            self.key_path: Path | None = None
        else:
            self._key, self.source, self.key_path = resolve_master_key(data_dir, create=create)
        self.fingerprint = fingerprint_key(self._key)

    def encrypt(self, value, context: str = ""):
        if value is None or value == "":
            return value
        text = value if isinstance(value, str) else str(value)
        if is_encrypted(text):
            # Validate that an already-sealed value belongs to this key/context, then re-seal with a fresh nonce.
            text = self.decrypt(text, context)
        nonce = os.urandom(NONCE_BYTES)
        sealed = AESGCM(self._key).encrypt(nonce, text.encode("utf-8"), _aad(context))
        return TOKEN_PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode("ascii")

    def decrypt(self, value, context: str = ""):
        if value is None or value == "":
            return value
        if not isinstance(value, str):
            raise SecretError("密文必须是文本。")
        if not value.startswith(TOKEN_PREFIX):
            return value  # legacy plaintext row, migrated on Repo.init
        payload = value[len(TOKEN_PREFIX):]
        try:
            raw = base64.b64decode(payload.encode("ascii") + b"=" * (-len(payload) % 4), altchars=b"-_", validate=True)
        except (binascii.Error, ValueError, UnicodeEncodeError):
            raise SecretError("密文格式损坏或已被篡改，无法解密。") from None
        if len(raw) < NONCE_BYTES + TAG_BYTES:
            raise SecretError("密文格式损坏或已被篡改，无法解密。")
        try:
            plain = AESGCM(self._key).decrypt(raw[:NONCE_BYTES], raw[NONCE_BYTES:], _aad(context))
        except InvalidTag:
            raise SecretError("无法解密已保存的凭据：主密钥不匹配、字段上下文不匹配或数据已损坏。") from None
        try:
            return plain.decode("utf-8")
        except UnicodeDecodeError:
            raise SecretError("解密后的凭据不是有效文本。") from None


def encrypt_text(value, context: str = "", *, data_dir: Path | str | None = None):
    return SecretBox(data_dir).encrypt(value, context)


def decrypt_text(value, context: str = "", *, data_dir: Path | str | None = None):
    return SecretBox(data_dir).decrypt(value, context)
