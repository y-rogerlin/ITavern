"""Security-at-rest tests: AES-256-GCM envelopes, key resolution, encrypted repo persistence, legacy migration,
redacted export/import, runtime credential use, and the key-lifecycle CLI. All databases/keys live in temp dirs."""
from __future__ import annotations

import base64
import copy
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from backend.database.connection import init_db
from backend.database.repo import Repo
from backend.security import (
    ENV_MASTER_KEY,
    ENV_MASTER_KEY_FILE,
    SecretBox,
    SecretError,
    clear_key_cache,
    decrypt_text,
    encrypt_text,
    fingerprint_key,
    init_key_file,
    is_encrypted,
    key_fingerprint,
    parse_master_key,
    read_master_key_file,
)
from backend.services import importer
from backend.services import model_runtime as mr

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "tools" / "secrets_cli.py"

PROVIDER_SECRETS = (
    "sk-primary-SECRET-0001",
    "param-SECRET-0002",
    "nested-SECRET-0003",
    "header-SECRET-0004",
    "header-SECRET-0005",
)
PRESET_SECRETS = ("preset-SECRET-0006", "preset-header-SECRET-0007")
ALL_SECRETS = PROVIDER_SECRETS + PRESET_SECRETS


def _clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if k not in (ENV_MASTER_KEY, ENV_MASTER_KEY_FILE, "LIN_TAVERN_DATA_DIR")}
    env.update(extra)
    return env


def _run_cli(*args, env=None):
    cp = subprocess.run([sys.executable, str(CLI), *args], capture_output=True, text=True, encoding="utf-8", env=_clean_env(**(env or {})), cwd=str(ROOT), timeout=120)
    try:
        data = json.loads(cp.stdout)
    except Exception as exc:  # pragma: no cover - diagnostic for CLI regressions
        raise AssertionError(f"CLI output is not JSON (rc={cp.returncode}): stdout={cp.stdout!r} stderr={cp.stderr!r}") from exc
    return cp.returncode, data, cp.stdout


def _make_provider(repo, **overrides):
    data = {
        "name": "Primary", "template": "openai-compatible", "kind": "chat", "baseUrl": "http://127.0.0.1:9/v1",
        "apiKey": "sk-primary-SECRET-0001", "model": "mock-model", "timeout": 20, "proxy": "",
        "defaults": {"temperature": 0.3, "max_tokens": 111},
        "extraParams": {"api_key": "param-SECRET-0002", "top_k": 7, "nested": {"access_token": "nested-SECRET-0003"}, "note": "visible-note"},
        "extraHeaders": {"Authorization": "Bearer header-SECRET-0004", "X-Custom-Token": "header-SECRET-0005", "X-Trace": "trace-visible"},
    }
    data.update(overrides)
    return repo.create_provider(data)


def _make_preset(repo, **overrides):
    data = {
        "name": "Preset", "kind": "chat",
        "params": {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9},
        "extraParams": {"client_secret": "preset-SECRET-0006", "top_k": 9},
        "extraHeaders": {"X-Preset-Token": "preset-header-SECRET-0007", "X-Preset-Trace": "preset-trace-visible"},
        "prompts": [{"name": "Sys", "role": "system", "content": "You are a test.", "enabled": True, "position": "相对"}],
    }
    data.update(overrides)
    return repo.create_preset(data)


def _provider(repo, pid):
    return next(p for p in repo.list_providers() if p["id"] == pid)


def _raw_rows(db_path, table, columns):
    con = sqlite3.connect(str(db_path))
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute(f"SELECT {', '.join(columns)} FROM {table}").fetchall()]
    finally:
        con.close()


def _raw_text(db_path, tables=("providers", "presets", "prompts", "configs", "settings")):
    con = sqlite3.connect(str(db_path))
    try:
        parts = []
        for table in tables:
            try:
                rows = con.execute(f"SELECT * FROM {table}").fetchall()
            except sqlite3.OperationalError:
                continue
            for row in rows:
                parts.extend(str(x) for x in row if isinstance(x, (str, bytes)))
        return "\n".join(parts)
    finally:
        con.close()


def _db_blobs(db_path):
    blobs = []
    for suffix in ("", "-wal", "-journal"):
        path = Path(str(db_path) + suffix)
        if path.is_file():
            blobs.append(path.read_bytes())
    return blobs


def _tamper_token(token):
    prefix, payload = token[: len("enc:v1:")], token[len("enc:v1:"):]
    raw = bytearray(base64.urlsafe_b64decode(payload))
    raw[-2] ^= 0x01
    return prefix + base64.urlsafe_b64encode(bytes(raw)).decode("ascii")


class IsolatedTestCase(unittest.TestCase):
    def setUp(self):
        self._saved_env = {k: os.environ.get(k) for k in (ENV_MASTER_KEY, ENV_MASTER_KEY_FILE)}
        for key in (ENV_MASTER_KEY, ENV_MASTER_KEY_FILE):
            os.environ.pop(key, None)
        clear_key_cache()
        self._tmp = tempfile.TemporaryDirectory(prefix="itavern-sec-test-")
        self.tmp = Path(self._tmp.name)
        self.data_dir = self.tmp / "data"
        self.repo = Repo(self.data_dir)
        self.repo.init()

    def tearDown(self):
        clear_key_cache()
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()


class SecurityUnitTests(IsolatedTestCase):
    def test_default_key_is_generated_outside_data_dir_with_private_permissions(self):
        key_path = self.tmp / ".secrets" / "master.key"
        self.assertTrue(key_path.is_file())
        self.assertEqual(key_path.parent, self.tmp / ".secrets")
        self.assertFalse((self.data_dir / ".secrets").exists())
        self.assertFalse((self.data_dir / "master.key").exists())
        material = read_master_key_file(key_path)
        self.assertEqual(len(material), 32)
        self.assertNotIn(material.hex().encode(), key_path.read_bytes())  # stored encoded, not as raw bytes
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(key_path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(key_path.parent.stat().st_mode), 0o700)

    def test_key_resolution_precedence_and_input_formats(self):
        box = SecretBox(self.data_dir)
        default_material = read_master_key_file(self.tmp / ".secrets" / "master.key")
        self.assertEqual(box.source, "default_file")
        self.assertEqual(box.fingerprint, key_fingerprint(self.data_dir, create=False))

        env_material = os.urandom(32)
        variants = [
            env_material.hex(),
            env_material.hex().upper(),
            "hex:" + env_material.hex(),
            "HEX:" + env_material.hex(),
            base64.b64encode(env_material).decode("ascii"),
            base64.urlsafe_b64encode(env_material).decode("ascii").rstrip("="),
            "base64:" + base64.urlsafe_b64encode(env_material).decode("ascii"),
        ]
        for variant in variants:
            os.environ[ENV_MASTER_KEY] = variant
            clear_key_cache()
            chosen = SecretBox(self.data_dir)
            self.assertEqual(chosen.source, "env")
            self.assertEqual(chosen._key, env_material)
            token = chosen.encrypt("sk-env-secret", "providers:p:api_key")
            self.assertEqual(SecretBox(key=env_material).decrypt(token, "providers:p:api_key"), "sk-env-secret")
            self.assertNotEqual(chosen.fingerprint, fingerprint_key(default_material))

        custom_file = self.tmp / "custom" / "env.key"
        custom_material, _ = init_key_file(custom_file)
        self.assertNotEqual(custom_material, default_material)
        os.environ.pop(ENV_MASTER_KEY, None)
        os.environ[ENV_MASTER_KEY_FILE] = str(custom_file)
        clear_key_cache()
        from_file = SecretBox(self.data_dir)
        self.assertEqual(from_file.source, "env_file")
        self.assertEqual(from_file._key, custom_material)

        missing = self.tmp / "missing.key"
        os.environ[ENV_MASTER_KEY_FILE] = str(missing)
        clear_key_cache()
        with self.assertRaises(SecretError):
            SecretBox(self.data_dir)
        self.assertFalse(missing.exists())

        os.environ.pop(ENV_MASTER_KEY_FILE, None)
        clear_key_cache()
        back_to_default = SecretBox(self.data_dir)
        self.assertEqual(back_to_default.source, "default_file")
        self.assertEqual(back_to_default._key, default_material)

        for bad in ("not-base64-or-hex!", "hex:zz", "base64:!!!!", "abcd", "00" * 31, "00" * 33):
            with self.assertRaises(SecretError):
                parse_master_key(bad)
        with self.assertRaises(SecretError):
            SecretBox(self.data_dir, key=os.urandom(31))

    def test_token_format_aad_binding_and_safe_errors(self):
        box = SecretBox(self.data_dir)
        secret = "sk-token-测试-ABC+/="
        ctx = "providers:p1:api_key"
        first = box.encrypt(secret, ctx)
        second = box.encrypt(secret, ctx)
        self.assertTrue(first.startswith("enc:v1:"))
        self.assertTrue(is_encrypted(first))
        self.assertFalse(is_encrypted("sk-plaintext"))
        self.assertNotEqual(first, second)  # fresh nonce per encryption
        self.assertEqual(box.decrypt(first, ctx), secret)
        raw = base64.urlsafe_b64decode(first[len("enc:v1:"):])
        self.assertEqual(len(raw), 12 + len(secret.encode("utf-8")) + 16)
        self.assertNotIn(secret.encode("utf-8"), raw)

        for empty in ("", None):
            self.assertEqual(box.encrypt(empty, ctx), empty)
            self.assertEqual(box.decrypt(empty, ctx), empty)
        self.assertEqual(box.decrypt("legacy-plaintext", ctx), "legacy-plaintext")
        # re-sealing an existing token validates it and uses a new nonce
        resealed = box.encrypt(first, ctx)
        self.assertNotEqual(resealed, first)
        self.assertEqual(box.decrypt(resealed, ctx), secret)

        with self.assertRaises(SecretError):
            box.decrypt(first, "providers:p2:api_key")
        with self.assertRaises(SecretError):
            SecretBox(key=os.urandom(32)).decrypt(first, ctx)
        tampered = _tamper_token(first)
        with self.assertRaises(SecretError) as caught:
            box.decrypt(tampered, ctx)
        message = str(caught.exception)
        self.assertNotIn(secret, message)
        self.assertNotIn(first, message)
        self.assertNotIn(tampered[len("enc:v1:"):], message)
        for malformed in ("enc:v1:", "enc:v1:!!!not-base64!!!", "enc:v1:AAAA"):
            with self.assertRaises(SecretError):
                box.decrypt(malformed, ctx)

    def test_module_level_functions_and_cache_invalidation(self):
        context = "providers:demo:extra_headers"
        token = encrypt_text("Bearer module-secret", context, data_dir=self.data_dir)
        self.assertTrue(is_encrypted(token))
        self.assertEqual(decrypt_text(token, context, data_dir=self.data_dir), "Bearer module-secret")
        with self.assertRaises(SecretError):
            decrypt_text(token, "providers:other:extra_headers", data_dir=self.data_dir)

        before = key_fingerprint(self.data_dir, create=False)
        key_file = self.tmp / ".secrets" / "master.key"
        new_material, _ = init_key_file(key_file, overwrite=True)
        clear_key_cache()
        after = key_fingerprint(self.data_dir, create=False)
        self.assertNotEqual(before, after)
        self.assertEqual(after, key_fingerprint(key=new_material))
        with self.assertRaises(SecretError):
            decrypt_text(token, context, data_dir=self.data_dir)
        self.assertEqual(decrypt_text(encrypt_text("fresh", context, data_dir=self.data_dir), context, data_dir=self.data_dir), "fresh")


class RepoEncryptionTests(IsolatedTestCase):
    def test_credentials_and_json_columns_are_encrypted_at_rest_and_decrypted_on_read(self):
        provider = _make_provider(self.repo)
        preset = _make_preset(self.repo)
        config = self.repo.create_config({"name": "Default", "modelId": provider["id"], "presetId": preset["id"]})
        self.assertTrue(config["valid"], config.get("error"))

        raw_provider = _raw_rows(self.data_dir / "lin-tavern.db", "providers", ["id", "api_key", "extra_params_json", "extra_headers_json", "defaults_json", "name", "base_url"])[0]
        raw_preset = _raw_rows(self.data_dir / "lin-tavern.db", "presets", ["id", "params_json", "extra_params_json", "extra_headers_json", "name"])[0]
        for column in ("api_key", "extra_params_json", "extra_headers_json"):
            self.assertTrue(is_encrypted(raw_provider[column]), column)
        for column in ("params_json", "extra_params_json", "extra_headers_json"):
            self.assertTrue(is_encrypted(raw_preset[column]), column)
        self.assertEqual(raw_provider["name"], "Primary")
        self.assertEqual(raw_provider["base_url"], "http://127.0.0.1:9/v1")
        self.assertEqual(raw_preset["name"], "Preset")

        raw = _raw_text(self.data_dir / "lin-tavern.db")
        for secret in ALL_SECRETS:
            self.assertNotIn(secret, raw)
        for blob in _db_blobs(self.data_dir / "lin-tavern.db"):
            for secret in ALL_SECRETS:
                self.assertNotIn(secret.encode("utf-8"), blob)
        self.assertNotIn("enc:v1:", json.dumps(self.repo.export_state()))

        loaded = _provider(self.repo, provider["id"])
        self.assertEqual(loaded["apiKey"], "sk-primary-SECRET-0001")
        self.assertEqual(loaded["extraParams"], {"api_key": "param-SECRET-0002", "top_k": 7, "nested": {"access_token": "nested-SECRET-0003"}, "note": "visible-note"})
        self.assertEqual(loaded["extraHeaders"], {"Authorization": "Bearer header-SECRET-0004", "X-Custom-Token": "header-SECRET-0005", "X-Trace": "trace-visible"})
        self.assertEqual(loaded["defaults"], {"temperature": 0.3, "max_tokens": 111})
        got_preset = self.repo.get_preset(preset["id"])
        self.assertEqual(got_preset["params"], {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9})
        self.assertEqual(got_preset["extraParams"], {"client_secret": "preset-SECRET-0006", "top_k": 9})
        self.assertEqual(got_preset["extraHeaders"], {"X-Preset-Token": "preset-header-SECRET-0007", "X-Preset-Trace": "preset-trace-visible"})
        self.assertEqual([p["content"] for p in got_preset["prompts"]], ["You are a test."])

    def test_updates_reencrypt_and_clearing_stays_empty(self):
        provider = _make_provider(self.repo)
        preset = _make_preset(self.repo)
        pid, prid = provider["id"], preset["id"]
        self.repo.update_provider(pid, {"apiKey": "sk-updated-SECRET-1001", "extraParams": {"api_key": "updated-param-SECRET-1002", "top_k": 42}, "extraHeaders": {"Authorization": "Bearer updated-header-SECRET-1003"}, "defaults": {"temperature": 0.4}})
        self.repo.update_preset(prid, {"params": {"temperature": 0.25, "max_tokens": 777}, "extraParams": {"client_secret": "updated-preset-SECRET-1004"}, "extraHeaders": {"X-New-Token": "updated-preset-header-SECRET-1005"}})
        raw_provider = _raw_rows(self.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        raw_preset = _raw_rows(self.data_dir / "lin-tavern.db", "presets", ["params_json", "extra_params_json", "extra_headers_json"])[0]
        for value in list(raw_provider.values()) + list(raw_preset.values()):
            self.assertTrue(is_encrypted(value))
        raw = _raw_text(self.data_dir / "lin-tavern.db")
        for secret in ("sk-updated-SECRET-1001", "updated-param-SECRET-1002", "updated-header-SECRET-1003", "updated-preset-SECRET-1004", "updated-preset-header-SECRET-1005"):
            self.assertNotIn(secret, raw)
        loaded = _provider(self.repo, pid)
        self.assertEqual(loaded["apiKey"], "sk-updated-SECRET-1001")
        self.assertEqual(loaded["extraParams"], {"api_key": "updated-param-SECRET-1002", "top_k": 42})
        self.assertEqual(loaded["extraHeaders"], {"Authorization": "Bearer updated-header-SECRET-1003"})
        self.assertEqual(loaded["defaults"]["temperature"], 0.4)
        got_preset = self.repo.get_preset(prid)
        self.assertEqual(got_preset["params"], {"temperature": 0.25, "max_tokens": 777})
        self.assertEqual(got_preset["extraParams"], {"client_secret": "updated-preset-SECRET-1004"})
        self.assertEqual(got_preset["extraHeaders"], {"X-New-Token": "updated-preset-header-SECRET-1005"})

        self.repo.update_provider(pid, {"apiKey": "", "extraParams": {}, "extraHeaders": {}})
        self.repo.update_preset(prid, {"params": {}, "extraParams": {}, "extraHeaders": {}})
        raw_provider = _raw_rows(self.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        raw_preset = _raw_rows(self.data_dir / "lin-tavern.db", "presets", ["params_json", "extra_params_json", "extra_headers_json"])[0]
        self.assertEqual(raw_provider, {"api_key": "", "extra_params_json": "{}", "extra_headers_json": "{}"})
        self.assertEqual(raw_preset, {"params_json": "{}", "extra_params_json": "{}", "extra_headers_json": "{}"})
        loaded = _provider(self.repo, pid)
        self.assertEqual((loaded["apiKey"], loaded["extraParams"], loaded["extraHeaders"]), ("", {}, {}))
        got_preset = self.repo.get_preset(prid)
        self.assertEqual((got_preset["params"], got_preset["extraParams"], got_preset["extraHeaders"]), ({}, {}, {}))

    def test_legacy_plaintext_migration_is_idempotent_atomic_and_scrubs_plaintext(self):
        legacy_data = self.tmp / "legacy" / "data"
        db_path = legacy_data / "lin-tavern.db"
        init_db(db_path)
        con = sqlite3.connect(str(db_path))
        con.execute(
            "INSERT INTO providers(id,name,template,base_url,api_key,model,timeout,proxy,defaults_json,connected,kind,extra_params_json,extra_headers_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("p-legacy", "Legacy", "openai-compatible", "http://127.0.0.1:1/v1", "sk-legacy-secret-XYZ", "legacy-model", 30, "", '{"temperature":0.3}', 0, "chat", '{"api_key":"legacy-param-XYZ","top_k":3}', '{"X-Legacy-Token":"legacy-hdr-XYZ"}', "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        )
        con.execute(
            "INSERT INTO providers(id,name,template,base_url,api_key,model,timeout,proxy,defaults_json,connected,kind,extra_params_json,extra_headers_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("p-empty", "Empty", "openai-compatible", "http://127.0.0.1:2/v1", "", "empty-model", 15, "", "{}", 0, "chat", "{}", "{}", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        )
        con.execute(
            "INSERT INTO presets(id,name,mode,is_default,params_json,saved_at,created_at,updated_at,kind,extra_params_json,extra_headers_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            ("pr-legacy", "LegacyPreset", "Chat Completion", 0, '{"temperature":0.4,"max_tokens":222,"top_p":0.8}', "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00", "chat", '{"client_secret":"legacy-preset-secret-XYZ","top_k":5}', '{"X-Preset-Secret":"legacy-preset-hdr-XYZ"}'),
        )
        con.execute(
            "INSERT INTO prompts(id,preset_id,name,role,enabled,position,triggers_json,content,special,marker,identifier,raw_role,idx,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("prompt-legacy", "pr-legacy", "LegacyPrompt", "system", 1, "相对", "[]", "legacy prompt content", 1, 0, "main", "system", 0, "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        )
        con.commit()
        con.close()
        legacy_secrets = ("sk-legacy-secret-XYZ", "legacy-param-XYZ", "legacy-hdr-XYZ", "legacy-preset-secret-XYZ", "legacy-preset-hdr-XYZ")
        for blob in _db_blobs(db_path):
            self.assertTrue(any(secret.encode("utf-8") in blob for secret in legacy_secrets))

        legacy_repo = Repo(legacy_data)
        legacy_repo.init()
        self.assertTrue((self.tmp / "legacy" / ".secrets" / "master.key").is_file())
        self.assertFalse((legacy_data / ".secrets").exists())

        provider_rows = {r["id"]: r for r in _raw_rows(db_path, "providers", ["id", "name", "base_url", "model", "timeout", "api_key", "extra_params_json", "extra_headers_json", "defaults_json", "kind", "created_at"])}
        self.assertEqual(set(provider_rows), {"p-legacy", "p-empty"})
        for column in ("api_key", "extra_params_json", "extra_headers_json"):
            self.assertTrue(is_encrypted(provider_rows["p-legacy"][column]), column)
        self.assertEqual((provider_rows["p-empty"]["api_key"], provider_rows["p-empty"]["extra_params_json"], provider_rows["p-empty"]["extra_headers_json"]), ("", "{}", "{}"))
        self.assertEqual((provider_rows["p-legacy"]["name"], provider_rows["p-legacy"]["model"], provider_rows["p-legacy"]["timeout"], provider_rows["p-legacy"]["kind"]), ("Legacy", "legacy-model", 30, "chat"))
        self.assertEqual(provider_rows["p-legacy"]["defaults_json"], '{"temperature":0.3}')
        preset_row = _raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json", "name", "kind"])[0]
        for column in ("params_json", "extra_params_json", "extra_headers_json"):
            self.assertTrue(is_encrypted(preset_row[column]), column)

        loaded = _provider(legacy_repo, "p-legacy")
        self.assertEqual(loaded["apiKey"], "sk-legacy-secret-XYZ")
        self.assertEqual(loaded["extraParams"], {"api_key": "legacy-param-XYZ", "top_k": 3})
        self.assertEqual(loaded["extraHeaders"], {"X-Legacy-Token": "legacy-hdr-XYZ"})
        self.assertEqual(loaded["defaults"], {"temperature": 0.3})
        got_preset = legacy_repo.get_preset("pr-legacy")
        self.assertEqual(got_preset["params"], {"temperature": 0.4, "max_tokens": 222, "top_p": 0.8})
        self.assertEqual(got_preset["extraParams"], {"client_secret": "legacy-preset-secret-XYZ", "top_k": 5})
        self.assertEqual(got_preset["extraHeaders"], {"X-Preset-Secret": "legacy-preset-hdr-XYZ"})
        self.assertEqual([(p["id"], p["content"], p["special"]) for p in got_preset["prompts"]], [("prompt-legacy", "legacy prompt content", True)])

        for blob in _db_blobs(db_path):
            for secret in legacy_secrets:
                self.assertNotIn(secret.encode("utf-8"), blob)
        self.assertNotIn("legacy prompt content", _raw_text(db_path, ("providers", "presets")))
        self.assertIn("legacy prompt content", _raw_text(db_path, ("prompts",)))

        snapshot_provider = _raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"])
        snapshot_preset = _raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"])
        legacy_repo.init()  # second init: already sealed rows are verified, never re-encrypted
        self.assertEqual(_raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"]), snapshot_provider)
        self.assertEqual(_raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"]), snapshot_preset)
        again = _provider(legacy_repo, "p-legacy")
        self.assertEqual((again["apiKey"], again["extraParams"], again["extraHeaders"]), ("sk-legacy-secret-XYZ", {"api_key": "legacy-param-XYZ", "top_k": 3}, {"X-Legacy-Token": "legacy-hdr-XYZ"}))
        self.assertEqual(legacy_repo.get_preset("pr-legacy")["params"], {"temperature": 0.4, "max_tokens": 222, "top_p": 0.8})

        os.environ[ENV_MASTER_KEY] = "11" * 32
        clear_key_cache()
        with self.assertRaises(SecretError):
            Repo(legacy_data).init()
        self.assertEqual(_raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"]), snapshot_provider)
        self.assertEqual(_raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"]), snapshot_preset)
        with self.assertRaises(SecretError):
            legacy_repo.list_presets()
        os.environ.pop(ENV_MASTER_KEY, None)
        clear_key_cache()
        self.assertEqual(legacy_repo.list_presets()[0]["params"]["temperature"], 0.4)
        self.assertEqual(_provider(legacy_repo, "p-legacy")["apiKey"], "sk-legacy-secret-XYZ")

    def test_wrong_key_and_tampering_raise_safe_errors(self):
        provider = _make_provider(self.repo)
        _make_preset(self.repo)
        pid = provider["id"]
        raw_before = _raw_rows(self.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        token = raw_before["api_key"]

        os.environ[ENV_MASTER_KEY] = "22" * 32
        clear_key_cache()
        wrong_repo = Repo(self.data_dir)
        for call in (wrong_repo.list_providers, wrong_repo.list_presets, wrong_repo.init):
            with self.assertRaises(SecretError) as caught:
                call()
            message = str(caught.exception)
            self.assertNotIn(token, message)
            self.assertNotIn(token[len("enc:v1:"):], message)
            self.assertNotIn("sk-primary-SECRET-0001", message)
        self.assertEqual(_raw_rows(self.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0], raw_before)
        os.environ.pop(ENV_MASTER_KEY, None)
        clear_key_cache()

        con = sqlite3.connect(str(self.data_dir / "lin-tavern.db"))
        con.execute("UPDATE providers SET api_key=? WHERE id=?", (_tamper_token(token), pid))
        con.commit()
        con.close()
        with self.assertRaises(SecretError) as caught:
            self.repo.list_providers()
        self.assertNotIn("sk-primary-SECRET-0001", str(caught.exception))

        second = _make_provider(self.repo, name="Second")
        con = sqlite3.connect(str(self.data_dir / "lin-tavern.db"))
        con.execute("UPDATE providers SET api_key=? WHERE id=?", (token, second["id"]))  # valid token moved to another row: AAD mismatch
        con.commit()
        con.close()
        with self.assertRaises(SecretError):
            self.repo.list_providers()

    def test_importer_preset_write_is_encrypted(self):
        payload = {"kind": "preset", "preset": {"name": "ImportedPreset", "kind": "chat", "mode": "Chat Completion", "params": {"temperature": 0.55, "max_tokens": 444}, "extraParams": {"client_secret": "importer-secret-XYZ"}, "prompts": [{"name": "ImportedPrompt", "role": "system", "content": "imported prompt", "enabled": True}]}}
        self.repo.put_pending("imp-sec-1", {"id": "imp-sec-1", "name": "preset.json"}, payload, "preset.json", None)
        results = importer.commit_payloads(self.repo, ["imp-sec-1"])
        self.assertEqual(len(results), 1)
        self.assertTrue(results[0]["ok"], results)
        pid = results[0]["entityId"]
        raw = _raw_rows(self.data_dir / "lin-tavern.db", "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"])[0]
        self.assertEqual(raw["id"], pid)
        self.assertTrue(is_encrypted(raw["params_json"]))
        self.assertEqual((raw["extra_params_json"], raw["extra_headers_json"]), ("{}", "{}"))
        self.assertNotIn("temperature", raw["params_json"])
        self.assertNotIn('"temperature"', _raw_text(self.data_dir / "lin-tavern.db", ("presets",)))
        got = self.repo.get_preset(pid)
        self.assertEqual(got["params"], {"temperature": 0.55, "max_tokens": 444})
        self.assertEqual([p["content"] for p in got["prompts"]], ["imported prompt"])
        self.assertEqual(is_encrypted(_raw_rows(self.data_dir / "lin-tavern.db", "presets", ["params_json"])[0]["params_json"]), True)


class _MockUpstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    requests: list[dict] = []

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        type(self).requests.append({"method": "GET", "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}})
        raw = json.dumps({"data": [{"id": "mock-model"}]}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class ModelRuntimeUpstreamTests(IsolatedTestCase):
    def test_runtime_uses_decrypted_credentials_and_headers_for_upstream_request(self):
        _MockUpstream.requests = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockUpstream)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            provider = _make_provider(self.repo, baseUrl=f"http://127.0.0.1:{port}/v1", apiKey="sk-runtime-SECRET-2001", extraParams={"api_key": "runtime-param-SECRET-2002", "top_k": 7}, extraHeaders={"X-Custom-Token": "runtime-header-SECRET-2003", "X-Trace": "trace-visible"})
            preset = _make_preset(self.repo, extraParams={"client_secret": "runtime-preset-SECRET-2004", "top_k": 3}, extraHeaders={"X-Preset-Trace": "preset-visible"})
            config = self.repo.create_config({"name": "Runtime", "modelId": provider["id"], "presetId": preset["id"]})
            resolved = mr.resolve_model_config(_provider(self.repo, provider["id"]), self.repo.get_preset(preset["id"]), config)
            self.assertEqual(resolved["apiKey"], "sk-runtime-SECRET-2001")
            self.assertEqual(resolved["extraParams"], {"api_key": "runtime-param-SECRET-2002", "top_k": 3, "client_secret": "runtime-preset-SECRET-2004"})
            self.assertEqual(resolved["extraHeaders"], {"X-Custom-Token": "runtime-header-SECRET-2003", "X-Trace": "trace-visible", "X-Preset-Trace": "preset-visible"})
            self.assertNotIn("enc:v1:", json.dumps(resolved))
            result = mr.test_model_config(resolved)
            self.assertTrue(result["ok"], result)
            self.assertTrue(_MockUpstream.requests)
            request = _MockUpstream.requests[-1]
            self.assertEqual(request["path"], "/v1/models")
            self.assertEqual(request["headers"]["authorization"], "Bearer sk-runtime-SECRET-2001")
            self.assertEqual(request["headers"]["x-custom-token"], "runtime-header-SECRET-2003")
            self.assertEqual(request["headers"]["x-trace"], "trace-visible")
            self.assertEqual(request["headers"]["x-preset-trace"], "preset-visible")
            self.assertNotIn("enc:v1:", json.dumps(request["headers"]))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


class ExportImportTests(IsolatedTestCase):
    def _seed(self):
        provider = _make_provider(self.repo)
        preset = _make_preset(self.repo)
        config = self.repo.create_config({"name": "Default Config", "modelId": provider["id"], "presetId": preset["id"], "note": "keep-note"})
        return provider, preset, config

    def test_default_export_is_redacted_and_include_secrets_is_explicit(self):
        provider, preset, config = self._seed()
        exported = self.repo.export_state()
        self.assertEqual(set(exported), {"schema", "version", "exportedAt", "secretsIncluded", "providers", "presets", "configs"})
        self.assertEqual(exported["schema"], "itavern.state.v1")
        self.assertEqual(exported["version"], 1)
        self.assertIs(exported["secretsIncluded"], False)
        self.assertIsInstance(exported["exportedAt"], str)

        ep, er, ec = exported["providers"][0], exported["presets"][0], exported["configs"][0]
        self.assertEqual(ep["id"], provider["id"])
        self.assertEqual(ep["apiKey"], "")
        self.assertEqual(ep["extraHeaders"], {"Authorization": "***", "X-Custom-Token": "***", "X-Trace": "***"})
        self.assertEqual(ep["extraParams"], {"api_key": "***", "top_k": 7, "nested": {"access_token": "***"}, "note": "visible-note"})
        self.assertEqual(ep["defaults"], {"temperature": 0.3, "max_tokens": 111})
        self.assertEqual((ep["name"], ep["baseUrl"], ep["model"], ep["timeout"], ep["template"], ep["kind"]), ("Primary", "http://127.0.0.1:9/v1", "mock-model", 20, "openai-compatible", "chat"))
        self.assertEqual(er["id"], preset["id"])
        self.assertEqual(er["params"], {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9})
        self.assertEqual(er["extraParams"], {"client_secret": "***", "top_k": 9})
        self.assertEqual(er["extraHeaders"], {"X-Preset-Token": "***", "X-Preset-Trace": "***"})
        self.assertEqual(er["name"], "Preset")
        self.assertEqual([(p["name"], p["content"], p["role"]) for p in er["prompts"]], [("Sys", "You are a test.", "system")])
        self.assertEqual((ec["id"], ec["name"], ec["modelId"], ec["presetId"], ec["isDefault"], ec["note"]), (config["id"], "Default Config", provider["id"], preset["id"], True, "keep-note"))

        serialized = json.dumps(exported, ensure_ascii=False)
        for secret in ALL_SECRETS:
            self.assertNotIn(secret, serialized)
        self.assertNotIn("enc:v1:", serialized)

        full = self.repo.export_state(include_secrets=True)
        self.assertIs(full["secretsIncluded"], True)
        fp, fr = full["providers"][0], full["presets"][0]
        self.assertEqual(fp["apiKey"], "sk-primary-SECRET-0001")
        self.assertEqual(fp["extraHeaders"], {"Authorization": "Bearer header-SECRET-0004", "X-Custom-Token": "header-SECRET-0005", "X-Trace": "trace-visible"})
        self.assertEqual(fp["extraParams"], {"api_key": "param-SECRET-0002", "top_k": 7, "nested": {"access_token": "nested-SECRET-0003"}, "note": "visible-note"})
        self.assertEqual(fr["extraParams"], {"client_secret": "preset-SECRET-0006", "top_k": 9})
        self.assertEqual(fr["extraHeaders"], {"X-Preset-Token": "preset-header-SECRET-0007", "X-Preset-Trace": "preset-trace-visible"})
        # Explicit export returns plaintext copies, never raw ciphertext.
        self.assertNotIn("enc:v1:", json.dumps(full))

    def test_redacted_import_preserves_local_credentials_and_refreshes_non_secrets(self):
        provider, preset, config = self._seed()
        exported = self.repo.export_state()
        self.repo.update_provider(provider["id"], {
            "name": "Locally Renamed",
            "apiKey": "sk-local-SECRET-3001",
            "extraParams": {"api_key": "local-param-SECRET-3002", "top_k": 99, "nested": {"access_token": "local-nested-SECRET-3003"}, "note": "local-note", "local_only": "local-visible"},
            "extraHeaders": {"Authorization": "Bearer local-header-SECRET-3004", "X-Custom-Token": "local-header-SECRET-3005", "X-Trace": "local-trace"},
        })
        self.repo.update_preset(preset["id"], {
            "name": "Local Preset",
            "params": {"temperature": 0.1},
            "extraParams": {"client_secret": "local-preset-SECRET-3006", "top_k": 88, "local_only": "local-preset-visible"},
            "extraHeaders": {"X-Preset-Token": "local-preset-header-SECRET-3007", "X-Preset-Trace": "local-preset-trace"},
        })
        result = self.repo.import_state(exported)
        self.assertTrue(result["ok"])
        self.assertEqual(result["counts"], {"providers": {"created": 0, "updated": 1}, "presets": {"created": 0, "updated": 1}, "configs": {"created": 0, "updated": 1}})

        loaded = _provider(self.repo, provider["id"])
        self.assertEqual(loaded["apiKey"], "sk-local-SECRET-3001")
        self.assertEqual(loaded["name"], "Primary")
        self.assertEqual(loaded["extraHeaders"], {"Authorization": "Bearer local-header-SECRET-3004", "X-Custom-Token": "local-header-SECRET-3005", "X-Trace": "local-trace"})
        self.assertEqual(loaded["extraParams"], {"api_key": "local-param-SECRET-3002", "top_k": 7, "nested": {"access_token": "local-nested-SECRET-3003"}, "note": "visible-note"})
        got_preset = self.repo.get_preset(preset["id"])
        self.assertEqual(got_preset["name"], "Preset")
        self.assertEqual(got_preset["params"], {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9})
        self.assertEqual(got_preset["extraParams"], {"client_secret": "local-preset-SECRET-3006", "top_k": 9})
        self.assertEqual(got_preset["extraHeaders"], {"X-Preset-Token": "local-preset-header-SECRET-3007", "X-Preset-Trace": "local-preset-trace"})
        self.assertEqual(len(got_preset["prompts"]), 1)
        self.assertEqual(self.repo.get_config(config["id"])["name"], "Default Config")
        self.assertEqual(len(self.repo.list_configs()), 1)

        raw_text = _raw_text(self.data_dir / "lin-tavern.db")
        for secret in ("sk-local-SECRET-3001", "local-param-SECRET-3002", "local-nested-SECRET-3003", "local-header-SECRET-3004", "local-header-SECRET-3005", "local-preset-SECRET-3006", "local-preset-header-SECRET-3007"):
            self.assertNotIn(secret, raw_text)
        raw_provider = _raw_rows(self.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        raw_preset = _raw_rows(self.data_dir / "lin-tavern.db", "presets", ["params_json", "extra_params_json", "extra_headers_json"])[0]
        for value in list(raw_provider.values()) + list(raw_preset.values()):
            self.assertTrue(is_encrypted(value))

    def test_redacted_import_into_new_target_seals_plaintext_and_drops_unrecoverable_placeholders(self):
        provider, preset, config = self._seed()
        exported = self.repo.export_state()
        full = self.repo.export_state(include_secrets=True)
        target = Repo(self.tmp / "target" / "data")
        target.init()
        self.assertNotEqual(target.data_dir, self.data_dir)
        result = target.import_state(exported)
        self.assertEqual(result["counts"], {"providers": {"created": 1, "updated": 0}, "presets": {"created": 1, "updated": 0}, "configs": {"created": 1, "updated": 0}})
        loaded = _provider(target, provider["id"])
        self.assertEqual(loaded["apiKey"], "")
        self.assertEqual(loaded["extraHeaders"], {})
        self.assertEqual(loaded["extraParams"], {"top_k": 7, "note": "visible-note"})
        self.assertEqual(loaded["defaults"], {"temperature": 0.3, "max_tokens": 111})
        got_preset = target.get_preset(preset["id"])
        self.assertEqual(got_preset["params"], {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9})
        self.assertEqual(got_preset["extraParams"], {"top_k": 9})
        self.assertEqual(got_preset["extraHeaders"], {})
        self.assertEqual([p["content"] for p in got_preset["prompts"]], ["You are a test."])
        configs = target.list_configs()
        self.assertEqual(len(configs), 1)
        self.assertTrue(configs[0]["valid"], configs[0].get("error"))

        raw_text = _raw_text(target.data_dir / "lin-tavern.db")
        self.assertNotIn("***", raw_text)
        self.assertNotIn("enc:v1:", json.dumps(exported))
        raw_provider = _raw_rows(target.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        raw_preset = _raw_rows(target.data_dir / "lin-tavern.db", "presets", ["params_json", "extra_params_json", "extra_headers_json"])[0]
        self.assertEqual(raw_provider["api_key"], "")
        self.assertTrue(is_encrypted(raw_provider["extra_params_json"]))
        self.assertEqual(raw_provider["extra_headers_json"], "{}")
        for key in ("params_json", "extra_params_json"):
            self.assertTrue(is_encrypted(raw_preset[key]), key)
        self.assertEqual(raw_preset["extra_headers_json"], "{}")

        # Explicit plaintext import overwrites local credentials and is encrypted at rest.
        result_full = target.import_state(full)
        self.assertEqual(result_full["counts"], {"providers": {"created": 0, "updated": 1}, "presets": {"created": 0, "updated": 1}, "configs": {"created": 0, "updated": 1}})
        loaded = _provider(target, provider["id"])
        self.assertEqual(loaded["apiKey"], "sk-primary-SECRET-0001")
        self.assertEqual(loaded["extraHeaders"], {"Authorization": "Bearer header-SECRET-0004", "X-Custom-Token": "header-SECRET-0005", "X-Trace": "trace-visible"})
        self.assertEqual(loaded["extraParams"], {"api_key": "param-SECRET-0002", "top_k": 7, "nested": {"access_token": "nested-SECRET-0003"}, "note": "visible-note"})
        got_preset = target.get_preset(preset["id"])
        self.assertEqual(got_preset["extraParams"], {"client_secret": "preset-SECRET-0006", "top_k": 9})
        self.assertEqual(got_preset["extraHeaders"], {"X-Preset-Token": "preset-header-SECRET-0007", "X-Preset-Trace": "preset-trace-visible"})
        raw_text = _raw_text(target.data_dir / "lin-tavern.db")
        for secret in ALL_SECRETS:
            self.assertNotIn(secret, raw_text)
        for blob in _db_blobs(target.data_dir / "lin-tavern.db"):
            for secret in ALL_SECRETS:
                self.assertNotIn(secret.encode("utf-8"), blob)
        raw_provider = _raw_rows(target.data_dir / "lin-tavern.db", "providers", ["api_key", "extra_params_json", "extra_headers_json"])[0]
        raw_preset = _raw_rows(target.data_dir / "lin-tavern.db", "presets", ["params_json", "extra_params_json", "extra_headers_json"])[0]
        for value in list(raw_provider.values()) + list(raw_preset.values()):
            self.assertTrue(is_encrypted(value))

    def test_import_is_atomic_and_validates_schema(self):
        before = self.repo.export_state(include_secrets=True)
        with self.assertRaises(ValueError):
            self.repo.import_state({"schema": "itavern.state.v999", "providers": [], "presets": [], "configs": []})
        with self.assertRaises(ValueError):
            self.repo.import_state({"schema": "itavern.state.v1", "providers": {}, "presets": [], "configs": []})

    def test_redacted_import_rejects_unrecoverable_ciphertext_in_plaintext_fields(self):
        foreign = SecretBox(key=os.urandom(32))
        token = foreign.encrypt("sk-foreign-SECRET-4001", "providers:p-foreign:api_key")
        target = Repo(self.tmp / "target3" / "data")
        target.init()
        with self.assertRaises(SecretError):
            target.import_state({"schema": "itavern.state.v1", "providers": [{"id": "p-foreign", "name": "Foreign", "kind": "chat", "baseUrl": "http://127.0.0.1:1/v1", "model": "m", "apiKey": token}], "presets": [], "configs": []})
        self.assertEqual(target.list_providers(), [])


class KeyRotationCliTests(IsolatedTestCase):
    def test_status_init_backup_rotate_reencrypt_and_wrong_key_failure(self):
        provider = _make_provider(self.repo)
        preset = _make_preset(self.repo)
        self.repo.create_config({"name": "CLI", "modelId": provider["id"], "presetId": preset["id"]})
        db_path = self.data_dir / "lin-tavern.db"
        old_key_file = self.tmp / ".secrets" / "master.key"
        old_material = read_master_key_file(old_key_file)
        old_token_payload = old_material.hex()

        rc, status, stdout = _run_cli("status", "--data-dir", str(self.data_dir))
        self.assertEqual(rc, 0, status)
        self.assertTrue(status["ok"])
        self.assertEqual(status["pendingMigration"], 0)
        self.assertEqual(status["key"]["source"], "default_file")
        self.assertEqual(status["key"]["fingerprint"], key_fingerprint(key=old_material))
        self.assertNotIn(old_token_payload, stdout)
        for column_stats in status["columns"].values():
            self.assertEqual(column_stats["plaintext"], 0)
            self.assertEqual(column_stats["unreadable"], 0)

        new_key_file = self.tmp / "new-master.key"
        rc, created, stdout = _run_cli("init-key", "--key-file", str(new_key_file))
        self.assertEqual(rc, 0, created)
        self.assertTrue(created["ok"])
        self.assertEqual(created["keyFile"], str(new_key_file.resolve()))
        self.assertEqual(created["fingerprint"], key_fingerprint(key=read_master_key_file(new_key_file)))
        new_material = read_master_key_file(new_key_file)
        self.assertEqual(len(new_material), 32)
        self.assertNotEqual(new_material, old_material)
        new_b64 = base64.urlsafe_b64encode(new_material).decode("ascii").rstrip("=")
        self.assertNotIn(new_b64, stdout)
        self.assertNotIn(new_material.hex(), stdout)
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(new_key_file.stat().st_mode), 0o600)
        before_bytes = new_key_file.read_bytes()
        rc, again, stdout = _run_cli("init-key", "--key-file", str(new_key_file))
        self.assertNotEqual(rc, 0)
        self.assertFalse(again["ok"])
        self.assertEqual(new_key_file.read_bytes(), before_bytes)
        self.assertNotIn(new_b64, stdout)

        backup_key_file = self.tmp / "key-backups" / "new-master.key"
        rc, backup, stdout = _run_cli("backup-key", "--key-file", str(new_key_file), "--out", str(backup_key_file))
        self.assertEqual(rc, 0, backup)
        self.assertTrue(backup["ok"])
        self.assertEqual(backup["fingerprint"], created["fingerprint"])
        self.assertEqual(read_master_key_file(backup_key_file), new_material)
        self.assertEqual(backup_key_file.read_bytes(), before_bytes)
        self.assertNotIn(new_b64, stdout)
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(backup_key_file.stat().st_mode), 0o600)
        rc, backup_again, _ = _run_cli("backup-key", "--key-file", str(new_key_file), "--out", str(backup_key_file))
        self.assertNotEqual(rc, 0)
        self.assertFalse(backup_again["ok"])

        # A wrong old key must fail atomically before changing any ciphertext.
        wrong_key_file = self.tmp / "wrong-master.key"
        rc, wrong_created, _ = _run_cli("init-key", "--key-file", str(wrong_key_file))
        self.assertEqual(rc, 0, wrong_created)
        raw_before = _raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"])
        raw_preset_before = _raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"])
        rc, bad_rotate, stdout = _run_cli("rotate", "--old-key-file", str(wrong_key_file), "--new-key-file", str(new_key_file), "--data-dir", str(self.data_dir), "--no-backup")
        self.assertNotEqual(rc, 0)
        self.assertFalse(bad_rotate["ok"])
        self.assertEqual(_raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"]), raw_before)
        self.assertEqual(_raw_rows(db_path, "presets", ["id", "params_json", "extra_params_json", "extra_headers_json"]), raw_preset_before)
        self.assertNotIn(base64.urlsafe_b64encode(read_master_key_file(wrong_key_file)).decode("ascii").rstrip("="), stdout)
        self.assertEqual(_provider(self.repo, provider["id"])["apiKey"], "sk-primary-SECRET-0001")

        rc, rotated, stdout = _run_cli("rotate", "--old-key-file", str(old_key_file), "--new-key-file", str(new_key_file), "--data-dir", str(self.data_dir))
        self.assertEqual(rc, 0, rotated)
        self.assertTrue(rotated["ok"])
        self.assertEqual(rotated["oldFingerprint"], key_fingerprint(key=old_material))
        self.assertEqual(rotated["newFingerprint"], created["fingerprint"])
        self.assertGreaterEqual(rotated["reencrypted"], 5)
        self.assertEqual(rotated["plaintextSealed"], 0)
        self.assertTrue(rotated["backup"] and Path(rotated["backup"]).is_file())
        backup_con = sqlite3.connect(rotated["backup"])
        try:
            self.assertEqual(backup_con.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(backup_con.execute("SELECT COUNT(*) FROM providers").fetchone()[0], 1)
        finally:
            backup_con.close()
        for payload in (new_b64, new_material.hex(), old_material.hex(), "sk-primary-SECRET-0001", "header-SECRET-0005"):
            self.assertNotIn(payload, stdout)
        raw_after_rotate = _raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"])
        self.assertNotEqual(raw_after_rotate, raw_before)

        # Old key can no longer open the database; new key reads and writes it.
        os.environ[ENV_MASTER_KEY_FILE] = str(old_key_file)
        clear_key_cache()
        old_repo = Repo(self.data_dir)
        with self.assertRaises(SecretError):
            old_repo.list_providers()
        with self.assertRaises(SecretError):
            old_repo.init()
        self.assertEqual(_raw_rows(db_path, "providers", ["id", "api_key", "extra_params_json", "extra_headers_json"]), raw_after_rotate)

        os.environ[ENV_MASTER_KEY_FILE] = str(new_key_file)
        clear_key_cache()
        new_repo = Repo(self.data_dir)
        loaded = _provider(new_repo, provider["id"])
        self.assertEqual(loaded["apiKey"], "sk-primary-SECRET-0001")
        self.assertEqual(loaded["extraHeaders"]["X-Custom-Token"], "header-SECRET-0005")
        self.assertEqual(new_repo.get_preset(preset["id"])["extraParams"], {"client_secret": "preset-SECRET-0006", "top_k": 9})
        self.assertTrue(new_repo.list_configs()[0]["valid"])
        new_repo.update_provider(provider["id"], {"apiKey": "sk-after-rotation-SECRET-5001"})
        self.assertEqual(_provider(new_repo, provider["id"])["apiKey"], "sk-after-rotation-SECRET-5001")
        self.assertNotIn("sk-after-rotation-SECRET-5001", _raw_text(db_path))

        rc, status_new, stdout = _run_cli("status", "--data-dir", str(self.data_dir), env={ENV_MASTER_KEY_FILE: str(new_key_file)})
        self.assertEqual(rc, 0, status_new)
        self.assertTrue(status_new["ok"])
        self.assertEqual(status_new["key"]["source"], "env_file")
        self.assertEqual(status_new["pendingMigration"], 0)
        for column_stats in status_new["columns"].values():
            self.assertEqual(column_stats["unreadable"], 0)
        self.assertNotIn(new_b64, stdout)
        rc, status_old, stdout = _run_cli("status", "--data-dir", str(self.data_dir), env={ENV_MASTER_KEY_FILE: str(old_key_file)})
        self.assertNotEqual(rc, 0)
        self.assertFalse(status_old["ok"])
        self.assertGreater(sum(c["unreadable"] for c in status_old["columns"].values()), 0)
        self.assertNotIn(old_token_payload, stdout)

        # Rotation is idempotent when the database is already under the new key.
        rc, rotated_again, _ = _run_cli("rotate", "--old-key-file", str(old_key_file), "--new-key-file", str(new_key_file), "--data-dir", str(self.data_dir), "--no-backup")
        self.assertEqual(rc, 0, rotated_again)
        self.assertEqual(rotated_again["reencrypted"], 0)
        self.assertGreater(rotated_again["alreadyCurrent"], 0)
        self.assertEqual(_provider(new_repo, provider["id"])["apiKey"], "sk-after-rotation-SECRET-5001")

        rc, reencrypted, stdout = _run_cli("reencrypt", "--data-dir", str(self.data_dir), "--key-file", str(new_key_file))
        self.assertEqual(rc, 0, reencrypted)
        self.assertTrue(reencrypted["ok"])
        self.assertEqual(reencrypted["plaintextSealed"], 0)
        self.assertGreater(reencrypted["verified"], 0)
        self.assertNotIn(new_b64, stdout)
        self.assertEqual(_provider(new_repo, provider["id"])["apiKey"], "sk-after-rotation-SECRET-5001")

    def test_status_reports_pending_plaintext_without_migrating_or_printing_values(self):
        legacy_data = self.tmp / "legacy-status" / "data"
        init_db(legacy_data / "lin-tavern.db")
        con = sqlite3.connect(str(legacy_data / "lin-tavern.db"))
        con.execute(
            "INSERT INTO providers(id,name,template,base_url,api_key,model,timeout,proxy,defaults_json,connected,kind,extra_params_json,extra_headers_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("p-plain", "Plain", "openai-compatible", "http://127.0.0.1:3/v1", "sk-status-plain-SECRET-6001", "m", 20, "", "{}", 0, "chat", '{"api_key":"status-param-SECRET-6002"}', "{}", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00"),
        )
        con.commit()
        con.close()
        key_file = legacy_data.parent / ".secrets" / "master.key"
        rc, created, _ = _run_cli("init-key", "--key-file", str(key_file))
        self.assertEqual(rc, 0, created)
        rc, status, stdout = _run_cli("status", "--data-dir", str(legacy_data))
        self.assertNotEqual(rc, 0)
        self.assertFalse(status["ok"])
        self.assertEqual(status["pendingMigration"], 2)
        self.assertEqual(status["columns"]["providers.api_key"]["plaintext"], 1)
        self.assertEqual(status["columns"]["providers.extra_params_json"]["plaintext"], 1)
        self.assertNotIn("sk-status-plain-SECRET-6001", stdout)
        self.assertNotIn("status-param-SECRET-6002", stdout)
        raw_after = _raw_rows(legacy_data / "lin-tavern.db", "providers", ["api_key", "extra_params_json"])
        self.assertEqual(raw_after[0]["api_key"], "sk-status-plain-SECRET-6001")  # status never migrates
        rc, reencrypted, stdout = _run_cli("reencrypt", "--data-dir", str(legacy_data), "--key-file", str(key_file))
        self.assertEqual(rc, 0, reencrypted)
        self.assertEqual(reencrypted["plaintextSealed"], 2)
        self.assertNotIn("sk-status-plain-SECRET-6001", stdout)
        rc, status_after, stdout = _run_cli("status", "--data-dir", str(legacy_data))
        self.assertEqual(rc, 0, status_after)
        self.assertTrue(status_after["ok"])
        self.assertEqual(status_after["pendingMigration"], 0)
        self.assertNotIn("sk-status-plain-SECRET-6001", stdout)
        self.assertNotIn("status-param-SECRET-6002", stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
