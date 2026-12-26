"""Regression tests for audit S-03: default exports must not leak unknown free-form secrets."""
from __future__ import annotations

import json
import tempfile
import unittest

import plugins.stage.tests  # noqa: F401  (registers plugins/stage/backend on backend.__path__)
from backend.database.repo import Repo
from backend.security import REDACTED, sanitize_url_credentials
from backend.stage.archive import _digest, export_archive, import_archive
from backend.stage.store import StageStore
from backend.stage.world import initial_world

USER = "s03-user-PLACEHOLDER"
PASSWORD = "s03-pass-PLACEHOLDER"
QUERY_KEY = "s03-query-key-PLACEHOLDER"
QUERY_SIG = "s03-query-sig-PLACEHOLDER"
PARAM_KEY = "s03-param-key-PLACEHOLDER"
PARAM_SIG = "s03-param-sig-PLACEHOLDER"
NESTED = "s03-nested-PLACEHOLDER"
ARRAY = "s03-array-PLACEHOLDER"
HEADER = "s03-header-PLACEHOLDER"
PRESET_PARAM = "s03-preset-param-PLACEHOLDER"
API_KEY = "sk-s03-api-key-PLACEHOLDER"
CALL_ERROR = "s03-calls-error-PLACEHOLDER"
STATE_ERROR = "s03-state-error-PLACEHOLDER"
TRACE = "s03-benign-trace-PLACEHOLDER"


class ExportRedactionRegressionTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.repo = Repo(self._td.name)
        self.repo.init()
        self.store = StageStore(self.repo.db_path)
        self.store.init()

    def tearDown(self):
        self._td.cleanup()

    def test_url_helper_redacts_userinfo_and_sensitive_query_only(self):
        cleaned = sanitize_url_credentials(f"https://{USER}:{PASSWORD}@api.example.test/v1?key={QUERY_KEY}&sig={QUERY_SIG}&api-version=2024-01-01&mode=chat")
        self.assertEqual(cleaned, "https://api.example.test/v1?key=***&sig=***&api-version=2024-01-01&mode=chat")
        self.assertEqual(sanitize_url_credentials(f"{USER}:{PASSWORD}@proxy.example.test:8080"), "proxy.example.test:8080")
        self.assertEqual(sanitize_url_credentials("http://127.0.0.1:9/v1"), "http://127.0.0.1:9/v1")

    def test_default_core_export_redacts_unknown_param_header_and_url_secrets(self):
        webhook = f"https://{USER}:{PASSWORD}@hooks.example.test/cb?token={QUERY_KEY}"
        provider = self.repo.create_provider({
            "name": "S03 Provider", "kind": "chat", "model": "s03-model", "timeout": 15, "apiKey": API_KEY,
            "baseUrl": f"https://{USER}:{PASSWORD}@api.example.test/v1?key={QUERY_KEY}&sig={QUERY_SIG}&api-version=2024-01-01&mode=chat",
            "proxy": f"http://{USER}:{PASSWORD}@proxy.example.test:8080",
            "defaults": {"temperature": 0.3, "max_tokens": 111, "stream": True},
            "extraParams": {
                "key": PARAM_KEY, "sig": PARAM_SIG, "nested": {"inner": [NESTED]}, "arr": [ARRAY, {"deep": NESTED}],
                "custom": PRESET_PARAM, "webhook": webhook, "top_k": 7, "temperature": 0.2, "note": "benign-note",
            },
            "extraHeaders": {"X-Unknown-Custom": HEADER, "Authorization": "Bearer " + HEADER, "X-Empty": ""},
        })
        preset = self.repo.create_preset({
            "name": "S03 Preset", "kind": "chat",
            "params": {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9, "stream": True},
            "extraParams": {"sig": PARAM_SIG, "custom": PRESET_PARAM, "nested": {"inner": [NESTED]}, "top_k": 9, "temperature": 0.4, "top_k_extra": 5},
            "extraHeaders": {"X-Custom": HEADER, "X-Preset-Token": HEADER},
            "prompts": [],
        })
        secrets = (API_KEY, USER, PASSWORD, QUERY_KEY, QUERY_SIG, PARAM_KEY, PARAM_SIG, NESTED, ARRAY, HEADER, PRESET_PARAM, webhook)

        exported = self.repo.export_state()
        self.assertIs(exported["secretsIncluded"], False)
        raw = json.dumps(exported, ensure_ascii=False)
        for secret in secrets:
            self.assertNotIn(secret, raw, f"default export leaked {secret}")

        ep = exported["providers"][0]
        self.assertEqual(ep["apiKey"], "")
        self.assertEqual(ep["baseUrl"], "https://api.example.test/v1?key=***&sig=***&api-version=2024-01-01&mode=chat")
        self.assertEqual(ep["proxy"], "http://proxy.example.test:8080")
        self.assertEqual(ep["defaults"], {"temperature": 0.3, "max_tokens": 111, "stream": True})
        self.assertEqual(ep["extraParams"], {
            "key": REDACTED, "sig": REDACTED, "nested": REDACTED, "arr": REDACTED, "custom": REDACTED, "webhook": REDACTED,
            "top_k": 7, "temperature": 0.2, "note": REDACTED,
        })
        self.assertEqual(ep["extraHeaders"], {"X-Unknown-Custom": REDACTED, "Authorization": REDACTED, "X-Empty": ""})
        er = exported["presets"][0]
        self.assertEqual(er["params"], {"temperature": 0.7, "max_tokens": 333, "top_p": 0.9, "stream": True})
        self.assertEqual(er["extraParams"], {"sig": REDACTED, "custom": REDACTED, "nested": REDACTED, "top_k": 9, "temperature": 0.4, "top_k_extra": REDACTED})
        self.assertEqual(er["extraHeaders"], {"X-Custom": REDACTED, "X-Preset-Token": REDACTED})

        full = self.repo.export_state(include_secrets=True)
        self.assertIs(full["secretsIncluded"], True)
        full_raw = json.dumps(full, ensure_ascii=False)
        for secret in secrets:
            self.assertIn(secret, full_raw, f"includeSecrets export lost {secret}")
        fp, fr = full["providers"][0], full["presets"][0]
        self.assertEqual((fp["id"], fp["apiKey"]), (provider["id"], API_KEY))
        self.assertEqual(fp["baseUrl"], f"https://{USER}:{PASSWORD}@api.example.test/v1?key={QUERY_KEY}&sig={QUERY_SIG}&api-version=2024-01-01&mode=chat")
        self.assertEqual(fp["proxy"], f"http://{USER}:{PASSWORD}@proxy.example.test:8080")
        self.assertEqual(fp["extraHeaders"], {"X-Unknown-Custom": HEADER, "Authorization": "Bearer " + HEADER, "X-Empty": ""})
        self.assertEqual(fp["extraParams"]["key"], PARAM_KEY)
        self.assertEqual(fp["extraParams"]["nested"], {"inner": [NESTED]})
        self.assertEqual(fr["extraParams"]["custom"], PRESET_PARAM)
        self.assertEqual(fr["extraHeaders"]["X-Preset-Token"], HEADER)

    def test_default_archive_omits_unknown_config_secrets_and_error_summaries(self):
        sid = "audit-s03-archive"
        config = {
            "protocol": "stage.event.v1", "engine": "world",
            "resolvedRoutes": {"character": {
                "configId": "cfg-s03", "model": "s03-model", "timeout": 15,
                "params": {"temperature": 0.5, "max_tokens": 100, "stream": True, "api_key": PARAM_KEY},
                "extraParams": {"key": PARAM_KEY, "sig": PARAM_SIG, "nested": {"inner": [NESTED]}, "arr": [ARRAY], "custom": PRESET_PARAM, "top_k": 7},
                "extraHeaders": {"X-Custom": HEADER, "X-Trace": TRACE, "Authorization": "Bearer " + HEADER},
                "baseUrl": f"https://{USER}:{PASSWORD}@api.example.test/v1?key={QUERY_KEY}&mode=chat",
                "proxy": f"http://{USER}:{PASSWORD}@proxy.example.test:8080",
                "apiKey": API_KEY,
            }},
            "media": {"voiceMap": {"a": "alloy"}, "autoIllustrate": False},
            "memory": {"topK": 4, "threshold": 0.2},
            "env": {"OPENAI_API_KEY": API_KEY, "CUSTOM_VALUE": HEADER},
            "scene": {"title": "S03 redaction"},
        }
        self.store.create_world_session(sid, "S03 archive", initial_world(seed=7), config=config, extra_state={"error": STATE_ERROR})
        self.store.record_model_call(sid, {"beatId": "b1", "role": "character", "actorId": "a", "status": "error", "attempt": 1, "error": f"upstream failed at https://{USER}:{PASSWORD}@api.example.test/v1?key={QUERY_KEY}: {CALL_ERROR}", "responseExcerpt": CALL_ERROR})
        self.store.record_model_call(sid, {"beatId": "b2", "role": "narrator", "status": "ok", "attempt": 1, "responseExcerpt": "benign narrative excerpt"})

        bundle = export_archive(self.store, sid)
        self.assertEqual(bundle["checksum"], _digest({k: v for k, v in bundle.items() if k != "checksum"}))
        raw = json.dumps(bundle, ensure_ascii=False)
        for secret in (API_KEY, USER, PASSWORD, QUERY_KEY, QUERY_SIG, PARAM_KEY, PARAM_SIG, NESTED, ARRAY, HEADER, PRESET_PARAM, CALL_ERROR, STATE_ERROR, TRACE):
            self.assertNotIn(secret, raw, f"default archive leaked {secret}")

        route = bundle["config"]["resolvedRoutes"]["character"]
        self.assertNotIn("apiKey", route)
        self.assertEqual(route["baseUrl"], "https://api.example.test/v1?key=***&mode=chat")
        self.assertEqual(route["proxy"], "http://proxy.example.test:8080")
        self.assertEqual(route["params"], {"temperature": 0.5, "max_tokens": 100, "stream": True})
        self.assertEqual(route["extraParams"], {"top_k": 7})
        self.assertEqual(route["extraHeaders"], {})
        self.assertEqual(bundle["config"]["env"], {})
        self.assertEqual(bundle["config"]["media"]["voiceMap"], {"a": "alloy"})
        self.assertEqual(bundle["config"]["memory"], {"topK": 4, "threshold": 0.2})

        error_call = next(c for c in bundle["calls"] if c["status"] == "error")
        ok_call = next(c for c in bundle["calls"] if c["status"] == "ok")
        self.assertEqual((error_call["error"], error_call["response_excerpt"]), ("", ""))
        self.assertEqual(ok_call["response_excerpt"], "benign narrative excerpt")
        self.assertEqual(bundle["state"]["error"], "")

        imported = import_archive(self.store, bundle, title="S03 imported")
        imported_raw = json.dumps(self.store.get_session(imported["sessionId"]), ensure_ascii=False)
        for secret in (API_KEY, USER, PASSWORD, QUERY_KEY, PARAM_KEY, PARAM_SIG, NESTED, ARRAY, HEADER, PRESET_PARAM, CALL_ERROR, STATE_ERROR, TRACE):
            self.assertNotIn(secret, imported_raw, f"imported archive leaked {secret}")


if __name__ == "__main__":
    unittest.main()
