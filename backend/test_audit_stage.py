"""Regression tests for v2.6.0 backend audit findings F2 (memory outbox race), F3 (stale media recovery), F4 (negative_prompt alias)."""
from __future__ import annotations

import base64
import copy
import json
import tempfile
import threading
import time
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import plugins.stage.tests  # noqa: F401  (registers plugins/stage/backend on backend.__path__)
from backend.database.connection import connect, transaction
from backend.database.repo import Repo
from backend.services import model_runtime as mr
from backend.stage.media import StageMediaService
from backend.stage.memory import StageMemoryService
from backend.stage.store import StageStore
from backend.stage.world import initial_world

PNG = b"\x89PNG\r\n\x1a\n" + b"audit-f3-recovered-image" * 2


class AuditStageRegressionTests(unittest.TestCase):
    def setUp(self):
        # Plugin runtime shutdown deliberately removes all backend.stage import roots; re-register source tree for this isolated unit test.
        import backend as backend_pkg
        import importlib
        from plugins.stage.tests import PLUGIN_BACKEND
        if PLUGIN_BACKEND not in backend_pkg.__path__:
            backend_pkg.__path__.append(PLUGIN_BACKEND)
        importlib.invalidate_caches()
        self._td = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.repo = Repo(self._td.name); self.repo.init()
        self.store = StageStore(self.repo.db_path); self.store.init()
        self.memory = StageMemoryService(self.store, self.repo)
        self.media = StageMediaService(self.store, self.repo)

    def tearDown(self):
        self._td.cleanup()

    def new_session(self, sid: str, *, embedding: bool = True) -> None:
        config = {"memory": {"embeddingConfigId": "cfg-embed"}} if embedding else {}
        self.store.create_world_session(sid, "audit", initial_world(seed=3), config=config)

    def job_rows(self, sid: str) -> dict[str, dict]:
        with closing(connect(self.store.db_path)) as conn:
            return {r["memory_id"]: dict(r) for r in conn.execute("SELECT memory_id,status,attempts,last_error FROM stage_memory_jobs WHERE session_id=?", (sid,)).fetchall()}

    # ---------- F2: embedding outbox race ----------
    def test_f2_concurrent_process_pending_runs_one_upstream_batch(self):
        sid = "audit-mem-race"; self.new_session(sid)
        first = self.memory.add_memory(sid, {"memoryType": "fact", "content": "钟楼地砖下藏着密道钥匙", "visibility": "public"})
        second = self.memory.add_memory(sid, {"memoryType": "fact", "content": "厨房的炉火一直没有熄灭", "visibility": "public"})
        entered = threading.Event(); release = threading.Event(); calls: list[list[str]] = []

        def fake_invoke(repo, config_id, kind, payload):
            self.assertEqual(kind, "embedding")
            calls.append(list(payload["input"])); entered.set()
            if not release.wait(5):
                raise RuntimeError("test release timed out")
            return {"ok": True, "model": "mock-embed", "vectors": [{"embedding": [1.0, 0.5, float(len(str(t))), 0.25]} for t in payload["input"]]}

        results: dict[str, dict] = {}; errors: dict[str, BaseException] = {}

        def drain(name: str) -> None:
            try:
                results[name] = self.memory.process_pending(sid, limit=16)
            except BaseException as exc:  # pragma: no cover - surfaced through the assertion below
                errors[name] = exc

        with patch.object(mr, "invoke_model", side_effect=fake_invoke), patch.object(mr, "resolve_config_by_id", side_effect=lambda repo, cid: {"configId": cid, "model": "mock-embed"}):
            t1 = threading.Thread(target=drain, args=("background",), daemon=True); t1.start()
            self.assertTrue(entered.wait(3), "first drain never reached the embedding upstream")
            t2 = threading.Thread(target=drain, args=("manual",), daemon=True); t2.start()
            try:
                time.sleep(0.25)
                self.assertTrue(t2.is_alive(), "second drain must wait for the in-process outbox lock")
                self.assertEqual(len(calls), 1, "only the first drain may call the embedding upstream while the batch is in flight")
            finally:
                release.set(); t1.join(5); t2.join(5)
        self.assertFalse(t1.is_alive()); self.assertFalse(t2.is_alive()); self.assertEqual(errors, {})
        self.assertEqual(len(calls), 1, "both concurrent drains must share exactly one upstream batch")
        self.assertEqual(sorted(calls[0]), sorted([first["content"], second["content"]]))
        self.assertEqual(sorted(r["processed"] for r in results.values()), [0, 2])
        self.assertEqual(sorted(r["done"] for r in results.values()), [0, 2])
        self.assertEqual(sum(r["done"] for r in results.values()), 2)
        jobs = self.job_rows(sid)
        for mid in (first["id"], second["id"]):
            rec = self.memory.get_memory(sid, mid)
            self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"], rec["hasEmbedding"]), ("done", 1, True))
            self.assertEqual((jobs[mid]["status"], jobs[mid]["attempts"], jobs[mid]["last_error"]), ("done", 1, ""))
        self.assertEqual(self.memory.list_memories(sid)["stats"]["jobs"], {"done": 2})
        self.assertEqual(self.memory.process_pending(sid)["processed"], 0)

    def test_f2_stale_failure_after_done_cannot_overwrite_jobs_or_memory(self):
        sid = "audit-mem-stale"; self.new_session(sid)
        mem = self.memory.add_memory(sid, {"memoryType": "fact", "content": "密道钥匙藏在钟楼地砖下", "visibility": "public"})

        def fake_invoke(repo, config_id, kind, payload):
            return {"ok": True, "model": "mock-embed", "vectors": [{"embedding": [0.25, 0.5, 0.75, 1.0]} for _ in payload["input"]]}

        with patch.object(mr, "invoke_model", side_effect=fake_invoke), patch.object(mr, "resolve_config_by_id", side_effect=lambda repo, cid: {"configId": cid, "model": "mock-embed"}):
            summary = self.memory.process_pending(sid)
        self.assertEqual((summary["done"], summary["stale"], summary["retry"], summary["failed"]), (1, 0, 0, 0))
        done = self.memory.get_memory(sid, mem["id"]); self.assertEqual((done["embeddingStatus"], done["embeddingAttempts"], done["hasEmbedding"]), ("done", 1, True))
        for stale_attempts in (0, 1):
            stale = {"memory_id": mem["id"], "session_id": sid, "attempts": stale_attempts, "max_attempts": 3}
            for permanent in (False, True):
                result = self.memory._fail_jobs([stale], "嵌入失败：迟到的失败" if not permanent else "未绑定嵌入配置，已退化关键词检索", permanent=permanent)
                self.assertEqual((result["retry"], result["failed"], result["skipped"], result["stale"]), (0, 0, 0, 1))
                rec = self.memory.get_memory(sid, mem["id"])
                self.assertEqual((rec["embeddingStatus"], rec["embeddingError"], rec["embeddingAttempts"], rec["hasEmbedding"]), ("done", "", 1, True))
                job = self.job_rows(sid)[mem["id"]]
                self.assertEqual((job["status"], job["attempts"], job["last_error"]), ("done", 1, ""))
        self.assertEqual(self.memory.list_memories(sid)["stats"]["jobs"], {"done": 1})

    # ---------- F3: stale generating media recovery with offset timestamps ----------
    def insert_asset(self, sid: str, mid: str, *, status: str, attempts: int, max_attempts: int, updated_at: str, error: str = "") -> None:
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with closing(connect(self.store.db_path)) as conn:
            with transaction(conn):
                conn.execute("INSERT INTO stage_media_assets(id,session_id,kind,purpose,status,config_id,config_version,model,cache_key,prompt,params_json,attempts,max_attempts,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, sid, "image", "illustration", status, "cfg-image", "f" * 32, "mock-image", f"cache-{mid}", "雨夜档案馆", "{}", attempts, max_attempts, error, now, updated_at))

    def test_f3_stale_generating_recovers_with_local_offset_timestamps(self):
        sid = "audit-media-stale"; self.new_session(sid, embedding=False)
        local_now = datetime.now(timezone(timedelta(hours=8)))
        stale_at = (local_now - timedelta(hours=2)).isoformat(timespec="seconds")
        fresh_at = local_now.isoformat(timespec="seconds")
        self.insert_asset(sid, "media-stale-retry", status="generating", attempts=1, max_attempts=2, updated_at=stale_at)
        self.insert_asset(sid, "media-stale-exhausted", status="generating", attempts=2, max_attempts=2, updated_at=stale_at)
        self.insert_asset(sid, "media-fresh", status="generating", attempts=1, max_attempts=2, updated_at=fresh_at)
        calls: list[dict] = []

        def fake_invoke(repo, config_id, kind, payload):
            calls.append({"configId": config_id, "kind": kind, "payload": payload})
            return {"ok": True, "model": "mock-image", "images": [{"b64_json": base64.b64encode(PNG).decode("ascii"), "mime": "image/png", "format": "png"}]}

        resolved = {"fingerprint": "f" * 32, "model": "mock-image", "providerId": "p", "presetId": "s"}
        with patch.object(self.media, "_resolve", return_value=resolved), patch.object(self.media, "_ledger"), patch.object(mr, "invoke_model", side_effect=fake_invoke):
            summary = self.media.process_pending(sid, limit=4)
        self.assertEqual((summary["processed"], summary["ready"], summary["failed"], summary["retrying"]), (1, 1, 0, 0))
        self.assertEqual(len(calls), 1, "only the recovered non-exhausted stale job should be claimed")
        retried = self.media.get(sid, "media-stale-retry")
        self.assertEqual((retried["status"], retried["attempts"], retried["error"], retried["hasData"]), ("ready", 2, "", True))
        exhausted = self.media.get(sid, "media-stale-exhausted")
        self.assertEqual((exhausted["status"], exhausted["attempts"], exhausted["hasData"]), ("failed", 2, False))
        self.assertIn("服务重启中断了媒体任务", exhausted["error"])
        fresh = self.media.get(sid, "media-fresh")
        self.assertEqual((fresh["status"], fresh["attempts"], fresh["error"], fresh["updatedAt"]), ("generating", 1, "", fresh_at))

    # ---------- F4: negative_prompt alias at the image runtime boundary ----------
    def test_f4_invoke_image_accepts_snake_case_negative_prompt_with_camel_precedence(self):
        captured: list[dict] = []

        def fake_json_call(method, url, headers, body, timeout, proxy):
            captured.append(copy.deepcopy(body))
            raw = json.dumps({"model": "mock-image", "data": [{"b64_json": base64.b64encode(PNG).decode("ascii")}]}).encode("utf-8")
            return 200, {}, raw

        resolved = {"baseUrl": "http://127.0.0.1:9/v1", "model": "mock-image", "params": {"size": "1024x1024"}, "extraParams": {}, "apiKey": "test-key", "timeout": 5, "proxy": "", "extraHeaders": {}}
        with patch.object(mr, "_json_call", side_effect=fake_json_call):
            from backend.stage.media import StageMediaService as MediaService
            params = MediaService._pick_params("image", {"negative_prompt": "blurry"})
            self.assertEqual(params, {"negative_prompt": "blurry"})
            out = mr.invoke_image(resolved, {"prompt": "雨夜档案馆", **params})
            self.assertTrue(out["ok"]); self.assertEqual(captured[-1].get("negative_prompt"), "blurry")
            out = mr.invoke_image(resolved, {"prompt": "雨夜档案馆", "negativePrompt": "watermark", "negative_prompt": "blurry"})
            self.assertTrue(out["ok"]); self.assertEqual(captured[-1].get("negative_prompt"), "watermark")
            out = mr.invoke_image(resolved, {"prompt": "雨夜档案馆", "negativePrompt": "", "negative_prompt": "blurry"})
            self.assertTrue(out["ok"]); self.assertNotIn("negative_prompt", captured[-1])
            out = mr.invoke_image(resolved, {"prompt": "雨夜档案馆"})
            self.assertTrue(out["ok"]); self.assertNotIn("negative_prompt", captured[-1])


if __name__ == "__main__":
    unittest.main()
