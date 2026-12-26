"""Async media asset subsystem (phase 4): image illustrations, TTS voice, STT transcription.

Jobs are persisted in stage_media_assets; a runtime worker drains them off the critical path, results are cached by
request hash, payload bytes live in SQLite for local content serving/archive portability, and every model call is
recorded in the stage_model_calls ledger so the cost dashboard includes media usage.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import re
import time
from contextlib import closing
from typing import Any

from ..database.connection import connect, new_id, now_iso, transaction
from ..database.repo import jdumps
from ..services import model_runtime as mr

MEDIA_KINDS = ("image", "tts", "stt")
MAX_ASSET_BYTES = 32 * 1024 * 1024
MAX_STT_INPUT_BYTES = 24 * 1024 * 1024
DEFAULT_MEDIA_CONFIG = {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None, "autoIllustrate": False, "autoNarrate": False, "voiceMap": {}}
MEDIA_LEASE_SECONDS = 600.0
_MEDIA_INTERRUPTED_ERROR = "服务重启中断了媒体任务"


def normalize_media_config(raw: Any) -> dict[str, Any]:
    cfg = copy.deepcopy(DEFAULT_MEDIA_CONFIG)
    raw = raw if isinstance(raw, dict) else {}
    src = raw.get("media") if isinstance(raw.get("media"), dict) else raw
    for k in ("imageConfigId", "ttsConfigId", "sttConfigId"):
        v = src.get(k)
        cfg[k] = str(v).strip() if isinstance(v, str) and v.strip() else None
    for k in ("autoIllustrate", "autoNarrate"):
        cfg[k] = bool(src.get(k))
    vm = src.get("voiceMap") if isinstance(src.get("voiceMap"), dict) else {}
    cfg["voiceMap"] = {str(k)[:80]: str(v)[:80] for k, v in list(vm.items())[:24] if str(v).strip()}
    return cfg


def _sha(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")).hexdigest()


class StageMediaService:
    def __init__(self, store, repo, *, lease_seconds: float | None = None, clock=None):
        self.store = store
        self.repo = repo
        self.db_path = store.db_path
        self._lease_seconds = float(MEDIA_LEASE_SECONDS if lease_seconds is None else lease_seconds)
        if self._lease_seconds <= 0: raise ValueError("lease_seconds must be positive")
        self._clock = clock or time.time
        self._ensure_lease_columns()

    def _ensure_lease_columns(self) -> None:
        """Additive, idempotent lease columns so databases created before media leasing keep working."""
        with closing(connect(self.db_path)) as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_media_assets)").fetchall()}
            if not cols:
                return
            for name, decl in (("lease_token", "TEXT"), ("lease_expires_at", "REAL")):
                if name in cols:
                    continue
                try:
                    conn.execute(f"ALTER TABLE stage_media_assets ADD COLUMN {name} {decl}")
                except Exception:
                    present = {r[1] for r in conn.execute("PRAGMA table_info(stage_media_assets)").fetchall()}
                    if name not in present:
                        raise
                    cols = present

    # ---------- config / provenance ----------
    def _resolve(self, cfg_id: str, kind: str) -> dict[str, Any]:
        info = self.repo.get_config(cfg_id)
        if not info or not info.get("valid") or not info.get("resolved"):
            raise ValueError(f"媒体配置不可用或引用的模型/预设失效：{cfg_id}")
        if info.get("kind") != kind:
            raise ValueError(f"配置「{info.get('name')}」类型为 {info.get('kind')}，不能用于 {kind} 媒体任务")
        r = info["resolved"]
        # fingerprint excludes credentials/headers: only effective model params/prompt template version identity.
        basis = {"configId": cfg_id, "kind": kind, "providerId": r.get("providerId"), "presetId": r.get("presetId"), "model": r.get("model"), "params": r.get("params") or {}, "extraParams": r.get("extraParams") or {}}
        return {"info": info, "resolved": r, "fingerprint": _sha(basis)[:32], "model": str(r.get("model") or ""), "providerId": r.get("providerId"), "presetId": r.get("presetId")}

    @staticmethod
    def _pick_params(kind: str, data: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if kind == "image":
            if data.get("negativePrompt") or data.get("negative_prompt"):
                out["negative_prompt"] = str(data.get("negativePrompt") or data.get("negative_prompt"))[:2000]
            for k, lim in (("size", 40), ("quality", 24), ("style", 24), ("response_format", 16), ("output_format", 16), ("background", 24), ("n", 2), ("seed", 20)):
                if k in data and data[k] not in (None, ""):
                    v = data[k]
                    if k in ("size", "quality", "style", "response_format", "output_format", "background"): out[k] = str(v)[:lim]
                    elif k == "n": out["n"] = max(1, min(10, int(v)))
                    elif k == "seed": out["seed"] = int(v)
            if out.get("response_format") not in (None, "url", "b64_json"): out.pop("response_format", None)
            if out.get("output_format") not in (None, "png", "jpeg", "webp", ""): out.pop("output_format", None)
        elif kind == "tts":
            for k, lim in (("voice", 80), ("response_format", 16), ("speed", 16), ("instructions", 2000)):
                if k in data and data[k] not in (None, ""): out[k] = str(data[k])[:lim] if k != "speed" else max(0.25, min(4.0, float(data[k])))
            if out.get("response_format") not in (None, "mp3", "opus", "aac", "flac", "wav", "pcm"): out.pop("response_format", None)
        elif kind == "stt":
            for k, lim in (("language", 24), ("prompt", 2000), ("filename", 120)):
                if k in data and data[k] not in (None, ""): out[k] = str(data[k])[:lim]
        return out

    def _public(self, row) -> dict[str, Any]:
        d = dict(row)
        d.pop("data", None); d.pop("input_audio", None); d.pop("session_id", None)
        d.pop("lease_token", None); d.pop("lease_expires_at", None)
        d["params"] = json.loads(d.pop("params_json") or "{}")
        d["segments"] = json.loads(d.pop("segments_json") or "[]")
        d["hasData"] = bool(row["data"]); d["bytes"] = int(row["bytes"] or 0)
        d["contentUrl"] = f"/api/stage/sessions/{row['session_id']}/media/{row['id']}/content" if row["data"] else None
        d["cacheKey"] = d.pop("cache_key", None)
        d["sourceAssetId"] = d.pop("source_asset_id", None)
        for old, new in (("config_id", "configId"), ("config_version", "configVersion"), ("input_asset_id", "inputAssetId"), ("input_text", "inputText"), ("input_mime", "inputMime"), ("event_seq", "eventSeq"), ("actor_id", "actorId"), ("remote_url", "remoteUrl"), ("revised_prompt", "revisedPrompt"), ("max_attempts", "maxAttempts"), ("completed_at", "completedAt"), ("created_at", "createdAt"), ("updated_at", "updatedAt")):
            if old in d: d[new] = d.pop(old)
            elif new not in d: d[new] = None
        return d

    # ---------- queries ----------
    def get(self, sid: str, mid: str, *, raw: bool = False):
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? AND id=?", (sid, mid)).fetchone()
        if not row: return None
        return dict(row) if raw else self._public(row)

    def list(self, sid: str, kind: str | None = None) -> dict[str, Any]:
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (sid,)).fetchone(): raise KeyError("stage session not found")
            if kind:
                if kind not in MEDIA_KINDS: raise ValueError("未知媒体类型")
                rows = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? AND kind=? ORDER BY created_at DESC, rowid DESC LIMIT 500", (sid, kind)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 500", (sid,)).fetchall()
        items = [self._public(r) for r in rows]
        stats = {"total": len(items), "byKind": {}, "byStatus": {}, "bytes": sum(i["bytes"] for i in items), "readyWithData": sum(1 for i in items if i["hasData"])}
        for it in items:
            stats["byKind"][it["kind"]] = stats["byKind"].get(it["kind"], 0) + 1; stats["byStatus"][it["status"]] = stats["byStatus"].get(it["status"], 0) + 1
        return {"items": items, "stats": stats, "kinds": list(MEDIA_KINDS)}

    def content(self, sid: str, mid: str) -> tuple[bytes, str, str] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT id, mime, data FROM stage_media_assets WHERE session_id=? AND id=? AND status='ready'", (sid, mid)).fetchone()
        if not row or not row["data"]: return None
        return bytes(row["data"]), str(row["mime"] or "application/octet-stream"), f"stage-media-{row['id']}"

    # ---------- enqueue / cache / retry ----------
    def create(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict): raise ValueError("request body must be an object")
        session = self.store.get_session(sid)
        if not session or not isinstance((session.get("state") or {}).get("sim"), dict): raise ValueError("只有世界演出支持媒体任务")
        kind = str(data.get("kind") or "").strip().lower()
        if kind not in MEDIA_KINDS: raise ValueError("kind 必须是 image / tts / stt")
        mcfg = normalize_media_config(session.get("config") or {})
        cfg_id = str(data.get("configId") or mcfg.get(f"{kind}ConfigId") or "").strip()
        if not cfg_id: raise ValueError(f"尚未绑定 {kind} 模型配置：请在会话配置或演出设置中选择对应类型的配置")
        resolved = self._resolve(cfg_id, kind)
        params = self._pick_params(kind, data)
        purpose = str(data.get("purpose") or {"image": "illustration", "tts": "narration", "stt": "transcription"}[kind])[:40]
        actor_id = str(data.get("actorId") or "")[:80] or None
        event_seq = int(data["eventSeq"]) if isinstance(data.get("eventSeq"), (int, float)) else None
        input_text = ""; input_audio = None; input_mime = None; input_asset_id = None; prompt = ""
        if kind == "image":
            prompt = str(data.get("prompt") or data.get("text") or "").strip()
            if not prompt: raise ValueError("图像生成需要 prompt")
            if len(prompt) > 8000: raise ValueError("图像 prompt 过长（最多 8000 字符）")
            if not params.get("response_format") and not params.get("output_format"):
                # Prefer inline base64 so generated assets can be cached/archived/exported locally; provider params may override.
                params["response_format"] = "b64_json"
        elif kind == "tts":
            input_text = str(data.get("inputText") or data.get("text") or data.get("input") or "").strip()
            if not input_text: raise ValueError("TTS 需要非空文本")
            if len(input_text) > 12000: raise ValueError("TTS 单次文本过长（最多 12000 字符）")
            if actor_id and actor_id in mcfg.get("voiceMap", {}) and not params.get("voice"): params["voice"] = mcfg["voiceMap"][actor_id]
        else:
            input_asset_id = str(data.get("inputAssetId") or "").strip() or None
            if input_asset_id:
                src = self.get(sid, input_asset_id, raw=True)
                if not src or src["status"] != "ready" or not src.get("data"): raise ValueError("STT 输入音频资产不存在或尚未就绪")
                if src["kind"] not in ("tts", "audio", "stt-input"): raise ValueError("STT 输入的资产类型必须是 TTS 音频")
                input_audio = bytes(src["data"]); input_mime = src.get("mime") or params.get("mimeType") or "audio/mpeg"; params.setdefault("filename", f"asset.{src.get('format') or 'mp3'}")
            else:
                raw_b64 = data.get("audioBase64")
                if not isinstance(raw_b64, str) or not raw_b64: raise ValueError("STT 需要 audioBase64 或同会话的 TTS inputAssetId")
                if raw_b64.startswith("data:") and "," in raw_b64[:100]:
                    head, raw_b64 = raw_b64.split(",", 1); m = re.match(r"data:([^;]+)", head); input_mime = m.group(1) if m else input_mime
                try: input_audio = base64.b64decode(raw_b64, validate=True)
                except Exception: raise ValueError("音频 Base64 无效")
                if not input_audio or len(input_audio) > MAX_STT_INPUT_BYTES: raise ValueError("音频大小需在 1 字节–24 MB 之间")
                filename = str(params.get("filename") or "audio.webm"); _, ext = __import__("os").path.splitext(filename)
                input_mime = str(data.get("mimeType") or input_mime or ("audio/" + ext.lstrip(".") if ext in (".mp3", ".wav", ".ogg", ".webm", ".m4a", ".flac") else "audio/webm"))[:80]
        digest_basis = {"kind": kind, "configId": cfg_id, "configVersion": resolved["fingerprint"], "prompt": prompt, "inputText": input_text, "params": params}
        if input_audio is not None: digest_basis["inputSha"] = hashlib.sha256(input_audio).hexdigest(); digest_basis["inputMime"] = input_mime
        cache_key = _sha(digest_basis)
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            if not data.get("force"):
                existing = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? AND cache_key=? AND status IN ('ready','pending','generating') ORDER BY CASE status WHEN 'ready' THEN 0 ELSE 1 END, created_at DESC LIMIT 1", (sid, cache_key)).fetchone()
                if existing:
                    pub = self._public(existing); pub["cached"] = True; pub["deduplicated"] = True; return pub
            mid = new_id("media")
            with transaction(conn):
                conn.execute("INSERT INTO stage_media_assets(id,session_id,kind,purpose,status,config_id,config_version,model,cache_key,prompt,params_json,input_text,input_audio,input_mime,input_asset_id,event_seq,actor_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, sid, kind, purpose, "pending", cfg_id, resolved["fingerprint"], resolved["model"], cache_key, prompt[:8000], jdumps(params), input_text[:12000], input_audio, input_mime, input_asset_id, event_seq, actor_id, now, now))
            row = conn.execute("SELECT * FROM stage_media_assets WHERE id=?", (mid,)).fetchone()
        pub = self._public(row); pub["cached"] = False; pub["deduplicated"] = False; return pub

    def retry(self, sid: str, mid: str) -> dict[str, Any]:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            if not row: raise KeyError("media asset not found")
            if row["status"] not in ("failed", "cancelled"): return self._public(row)
            with transaction(conn):
                conn.execute("UPDATE stage_media_assets SET status='pending', attempts=0, error='', lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?", (now_iso(), mid))
                # A retry is an explicit force request: detach from old cache key so a failed twin cannot shadow it.
            row = conn.execute("SELECT * FROM stage_media_assets WHERE id=?", (mid,)).fetchone()
        return self._public(row)

    def cancel(self, sid: str, mid: str) -> dict[str, Any]:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            if not row: raise KeyError("media asset not found")
            if row["status"] == "pending":
                with transaction(conn): conn.execute("UPDATE stage_media_assets SET status='cancelled', error='已取消', updated_at=? WHERE id=?", (now_iso(), mid))
                row = conn.execute("SELECT * FROM stage_media_assets WHERE id=?", (mid,)).fetchone()
        return self._public(row)

    # ---------- worker ----------
    def _ledger(self, sid: str, row, res: dict[str, Any], ok: bool, attempt: int, latency: int) -> None:
        usage = res.get("usage") if isinstance(res.get("usage"), dict) else {}
        excerpt = (str(res.get("error") or res.get("text") or "") or (f"image {len(res.get('images') or [])} · {res.get('revisedPrompt') or ''}" if ok else ""))[:280]
        try:
            self.store.record_model_call(sid, {"beatId": f"media:{row['id']}", "role": str(row["kind"]), "actorId": str(row.get("actor_id") or ""), "providerId": "", "configId": row["config_id"], "configVersion": row["config_version"], "presetId": None, "presetVersion": "", "promptVersion": "media.asset.v1", "schemaVersion": "media.result.v1", "callKind": str(row["kind"]), "model": str(res.get("model") or row.get("model") or ""), "status": "ok" if ok else "error", "attempt": attempt, "promptTokens": int(usage.get("prompt_tokens") or usage.get("promptTokens") or 0), "completionTokens": int(usage.get("completion_tokens") or usage.get("completionTokens") or 0), "totalTokens": int(usage.get("total_tokens") or usage.get("totalTokens") or 0), "cachedTokens": 0, "latencyMs": latency, "error": "" if ok else str(res.get("error") or "")[:1000], "responseExcerpt": excerpt})
        except Exception:
            pass

    def _now_epoch(self) -> float:
        return float(self._clock())

    def _finish_error(self, sid: str, row, res: dict[str, Any], latency: int) -> tuple[str, str, bool]:
        attempts = int(row["attempts"] or 0); err = str(res.get("error") or "媒体模型调用失败")[:1200]
        status = "pending" if attempts < int(row["max_attempts"] or 2) else "failed"
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                # Only the worker still holding this exact, unexpired lease/attempt may record the failure.
                cur = conn.execute("UPDATE stage_media_assets SET status=?, error=?, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE id=? AND status='generating' AND attempts=? AND lease_token=? AND lease_expires_at IS NOT NULL AND lease_expires_at > ?", (status, err, now_iso(), row["id"], attempts, row.get("lease_token"), self._now_epoch()))
        applied = cur.rowcount == 1
        if applied:
            self._ledger(sid, row, res, False, attempts, latency)
        return status, err, applied

    def _claim_batch(self, sid: str, limit: int) -> list[dict[str, Any]]:
        """Recover expired leases and atomically claim pending rows in one BEGIN IMMEDIATE transaction."""
        now = now_iso(); now_epoch = self._now_epoch(); expires_at = now_epoch + self._lease_seconds
        claims: list[dict[str, Any]] = []
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                # Leased rows expire on the injected lease clock; pre-lease rows keep the legacy +08-safe timestamp grace.
                conn.execute("UPDATE stage_media_assets SET status=CASE WHEN attempts>=max_attempts THEN 'failed' ELSE 'pending' END, error=CASE WHEN error='' THEN ? ELSE error END, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE session_id=? AND status='generating' AND ((lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?) OR ((lease_token IS NULL OR lease_expires_at IS NULL) AND julianday(updated_at) < julianday('now','-10 minutes')))", (_MEDIA_INTERRUPTED_ERROR, now, sid, now_epoch))
                rows = conn.execute("SELECT id, attempts FROM stage_media_assets WHERE session_id=? AND status='pending' ORDER BY created_at, rowid LIMIT ?", (sid, max(1, int(limit)))).fetchall()
                for r in rows:
                    old_attempts = int(r["attempts"] or 0); token = new_id("mlease")
                    cur = conn.execute("UPDATE stage_media_assets SET status='generating', attempts=attempts+1, lease_token=?, lease_expires_at=?, updated_at=? WHERE id=? AND status='pending' AND attempts=?", (token, expires_at, now, r["id"], old_attempts))
                    if cur.rowcount != 1:
                        continue
                    claims.append({"id": r["id"], "attempts": old_attempts + 1, "lease_token": token, "lease_expires_at": expires_at})
        return claims

    def process_pending(self, sid: str, limit: int = 4) -> dict[str, Any]:
        summary: dict[str, Any] = {"processed": 0, "ready": 0, "failed": 0, "retrying": 0, "stale": 0, "assets": [], "errors": []}
        for claim in self._claim_batch(sid, limit):
            mid = claim["id"]; token = claim["lease_token"]; claimed_attempts = int(claim["attempts"])
            row = self.get(sid, mid, raw=True)
            if not row: continue
            summary["processed"] += 1
            try:
                resolved = self._resolve(row["config_id"], row["kind"])
            except Exception as exc:
                status, err, applied = self._finish_error(sid, row, {"error": str(exc)}, 0)
                if not applied:
                    summary["stale"] += 1; continue
                summary["failed" if status == "failed" else "retrying"] += 1; summary["errors"].append({"id": mid, "error": err}); summary["assets"].append(self.get(sid, mid)); continue
            kind = row["kind"]; params = json.loads(row["params_json"] or "{}"); payload: dict[str, Any] = {}
            if kind == "image":
                payload = {"prompt": row["prompt"], **params}
            elif kind == "tts":
                payload = {"input": row["input_text"], **params}
                if params.get("response_format") in ("pcm",): payload["response_format"] = "pcm"  # raw PCM kept verbatim; caller handles format
            else:
                if not row.get("input_audio"):
                    status, err, applied = self._finish_error(sid, row, {"error": "STT 输入音频缺失"}, 0)
                    if not applied:
                        summary["stale"] += 1; continue
                    summary["failed" if status == "failed" else "retrying"] += 1; summary["errors"].append({"id": mid, "error": err}); summary["assets"].append(self.get(sid, mid)); continue
                payload = {"audioBase64": base64.b64encode(row["input_audio"]).decode("ascii"), "mimeType": row["input_mime"] or params.get("mimeType") or "audio/webm", "filename": params.get("filename") or "audio.webm", "language": params.get("language"), "prompt": params.get("prompt")}
            res = mr.invoke_model(self.repo, row["config_id"], kind, payload)
            latency = int(res.get("latencyMs") or 0)
            if not res.get("ok"):
                status, err, applied = self._finish_error(sid, row, res, latency)
                if not applied:
                    summary["stale"] += 1; continue
                summary["failed" if status == "failed" else "retrying"] += 1; summary["errors"].append({"id": mid, "error": err}); summary["assets"].append(self.get(sid, mid)); continue
            try:
                upd = {"status": "ready", "error": "", "model": str(res.get("model") or row.get("model") or ""), "completed_at": now_iso(), "updated_at": now_iso(), "bytes": 0, "mime": None, "format": None, "data": None, "remote_url": None, "revised_prompt": None, "transcription": None, "segments_json": "[]"}
                if kind == "image":
                    images = res.get("images") or []; first = images[0] if images else {}
                    if first.get("b64_json"):
                        try: raw = base64.b64decode(first["b64_json"], validate=True)
                        except Exception: raise ValueError("上游图像 Base64 无效")
                        if not raw or len(raw) > MAX_ASSET_BYTES: raise ValueError("图像大小超出本地资产限制（1B–32MB）")
                        upd.update({"data": raw, "bytes": len(raw), "mime": first.get("mime") or "image/png", "format": first.get("format") or params.get("output_format") or "png", "revised_prompt": first.get("revisedPrompt") or res.get("revisedPrompt") or "", "remote_url": first.get("url")})
                    elif first.get("url"):
                        upd.update({"remote_url": str(first["url"])[:4000], "revised_prompt": first.get("revisedPrompt") or res.get("revisedPrompt") or "", "mime": "image/*", "format": "url"})
                    else: raise ValueError("上游图像响应无有效内容")
                elif kind == "tts":
                    try: raw = base64.b64decode(res.get("audioBase64") or "", validate=True)
                    except Exception: raise ValueError("上游 TTS 音频 Base64 无效")
                    if not raw or len(raw) > MAX_ASSET_BYTES: raise ValueError("音频大小超出本地资产限制（1B–32MB）")
                    upd.update({"data": raw, "bytes": len(raw), "mime": res.get("mime") or "audio/mpeg", "format": res.get("format") or params.get("response_format") or "mp3"})
                else:
                    text = str(res.get("text") or "")
                    if not text.strip(): raise ValueError("STT 返回文本为空")
                    upd.update({"transcription": text[:20000], "segments_json": jdumps(res.get("segments") or []), "mime": "text/plain; charset=utf-8", "format": "json", "data": text.encode("utf-8"), "bytes": len(text.encode("utf-8"))})
                with closing(connect(self.db_path)) as conn:
                    with transaction(conn):
                        # Only the worker still holding this exact, unexpired lease/attempt may store bytes or mark ready.
                        cur = conn.execute("UPDATE stage_media_assets SET status=?, error=?, model=?, mime=?, format=?, data=?, bytes=?, remote_url=?, revised_prompt=?, transcription=?, segments_json=?, completed_at=?, updated_at=?, lease_token=NULL, lease_expires_at=NULL WHERE id=? AND status='generating' AND attempts=? AND lease_token=? AND lease_expires_at IS NOT NULL AND lease_expires_at > ?", (upd["status"], upd["error"], upd["model"], upd["mime"], upd["format"], upd["data"], upd["bytes"], upd["remote_url"], upd["revised_prompt"], upd["transcription"], upd["segments_json"], upd["completed_at"], upd["updated_at"], mid, claimed_attempts, token, self._now_epoch()))
                if cur.rowcount != 1:
                    summary["stale"] += 1; continue
                self._ledger(sid, row, res, True, claimed_attempts, latency); summary["ready"] += 1; summary["assets"].append(self.get(sid, mid))
            except Exception as exc:
                status, err, applied = self._finish_error(sid, row, {"error": str(exc), "model": res.get("model")}, latency)
                if not applied:
                    summary["stale"] += 1; continue
                summary["failed" if status == "failed" else "retrying"] += 1; summary["errors"].append({"id": mid, "error": err}); summary["assets"].append(self.get(sid, mid))
        return summary

    def auto_jobs(self, sid: str, events: list[dict[str, Any]]) -> list[str]:
        """After a canonical narrative commit, enqueue optional non-blocking illustration / voice jobs for committed beats only."""
        session = self.store.get_session(sid) or {}; cfg = normalize_media_config(session.get("config") or {})
        ids: list[str] = []; cast = {c.get("id"): c for c in ((session.get("config") or {}).get("cast") or [])}
        for ev in events:
            if ev.get("type") != "narrative.committed": continue
            p = ev.get("payload") or {}; text = str(p.get("text") or ""); seq = ev.get("seq"); actor = p.get("mainActorId") or p.get("actorId") or ""
            if cfg.get("autoIllustrate") and cfg.get("imageConfigId") and text.strip():
                try:
                    a = self.create(sid, {"kind": "image", "purpose": "illustration", "configId": cfg["imageConfigId"], "prompt": f"电影感插画，无文字水印。{text.strip()[:1200]}", "eventSeq": seq, "actorId": actor, "size": "1024x1024"}); ids.append(a["id"])
                except Exception: pass
            if cfg.get("autoNarrate") and cfg.get("ttsConfigId") and text.strip():
                try:
                    voice = cfg.get("voiceMap", {}).get(actor)
                    a = self.create(sid, {"kind": "tts", "purpose": "narration", "configId": cfg["ttsConfigId"], "inputText": text.strip()[:4000], "eventSeq": seq, "actorId": actor, **({"voice": voice} if voice else {})}); ids.append(a["id"])
                except Exception: pass
        return ids
