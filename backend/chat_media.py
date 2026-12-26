"""Durable explicit-chat media jobs: image generation, speech-to-text, text-to-speech.

Core chat owns these tables/API and never imports the optional stage plugin. A single background worker claims jobs
with token/attempt/expiry fencing so restart recovery or a late upstream response cannot overwrite a newer result.
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta
from contextlib import closing
from pathlib import Path
from typing import Any

from . import chat_blocks as blocks
from .database.connection import connect, new_id, now_iso, transaction
from .security import redact_urls_in_text
from .services import model_runtime as mr

MAX_PROMPT = 8000
MAX_TTS = 12000
MAX_AUDIO = 24 * 1024 * 1024
BINDING_KEYS = {"image": "imageConfigId", "tts": "ttsConfigId", "stt": "sttConfigId"}
IMAGE_MIME = {"png": "image/png", "jpeg": "image/jpeg", "jpg": "image/jpeg", "webp": "image/webp", "gif": "image/gif"}
AUDIO_EXT = {"audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/aac": "aac", "audio/flac": "flac", "audio/webm": "webm", "audio/mp4": "m4a"}


def _loads(value: Any, default: Any):
    try:
        return json.loads(value) if isinstance(value, str) else default
    except Exception:
        return default


def _error_text(exc: Exception) -> str:
    text = redact_urls_in_text(str(getattr(exc, "message", "") or exc))
    return re.sub(r"(?i)(bearer\s+|sk-)[A-Za-z0-9._~+/=-]+", r"\1[redacted]", text)[:500]


class ChatMediaError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "chat_media_error"):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


class ChatMediaManager:
    def __init__(self, repo: Any, *, lease_seconds: float = 300.0, poll_seconds: float = 0.15, start_worker: bool = True):
        self.repo = repo
        self.db_path = Path(repo.db_path)
        self.lease_seconds = max(0.2, float(lease_seconds))
        self.poll_seconds = max(0.02, float(poll_seconds))
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self._start_worker = bool(start_worker)
        self.blocks = blocks.BlockStore(self.db_path)
        self.blocks.init()

    def start(self):
        if self._thread is not None or not self._start_worker:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="itavern-chat-media", daemon=True)
        self._thread.start()

    def wake(self):
        self._wake.set()

    def shutdown(self, timeout: float = 3.0):
        self._stop.set(); self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=timeout)
            self._thread = None

    def _public(self, row) -> dict:
        result = _loads(row["result_json"], {})
        params_public = _loads(row["params_json"], {})
        status = row["status"]
        kind = row["kind"]
        out = {"id": row["id"], "sessionId": row["session_id"], "messageId": row["message_id"], "kind": kind, "status": status,
               "configId": row["config_id"], "configName": row["config_name"], "model": row["model"], "prompt": row["prompt"] if kind == "image" else "",
               "attempts": int(row["attempts"] or 0), "maxAttempts": int(row["max_attempts"] or 3), "error": blocks.safe_error(row["error"]),
               "createdAt": row["created_at"], "updatedAt": row["updated_at"], "completedAt": row["completed_at"],
               "mime": row["output_mime"] or row["input_mime"], "filename": row["output_filename"] or row["input_filename"],
               "hasOutput": bool(row["output_data"]), "automation": params_public.get("automation") or "", "transcript": row["transcript"] if status == "ready" else "", "result": result,
               "blockId": (row["block_id"] if "block_id" in row.keys() else None),
               "placement": params_public.get("placement") if isinstance(params_public.get("placement"), dict) else None}
        if status == "ready":
            out["contentUrl"] = f"/api/chat/media/{row['id']}/content"
        return out

    _JOB_SELECT = "SELECT j.*, b.id AS block_id FROM chat_media_jobs j LEFT JOIN chat_media_blocks b ON b.job_id=j.id "

    def _row(self, job_id: str):
        with closing(connect(self.db_path)) as conn:
            return conn.execute(self._JOB_SELECT + "WHERE j.id=?", (job_id,)).fetchone()

    def get_job(self, job_id: str) -> dict | None:
        row = self._row(job_id)
        return self._public(row) if row else None

    def list_jobs(self, session_id: str, limit: int = 100) -> list[dict]:
        limit = max(1, min(int(limit or 100), 200))
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (session_id,)).fetchone():
                raise ChatMediaError("会话不存在", 404, "session_not_found")
            rows = conn.execute(self._JOB_SELECT + "WHERE j.session_id=? ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?", (session_id, limit)).fetchall()
        return [self._public(r) for r in rows]

    def list_blocks(self, session_id: str, limit: int = 200) -> list[dict]:
        return self.blocks.list_blocks(session_id, limit)

    def bind_turn(self, sid_or_data, turn_id=None, message_id=None) -> dict:
        return self.blocks.bind_turn(sid_or_data, turn_id, message_id)

    def bind_turn_matches(self, sid: str, message_id: str) -> int:
        return self.blocks.bind_turn_matches(sid, message_id)

    def content(self, job_id: str) -> dict | None:
        row = self._row(job_id)
        if not row:
            return None
        blob = row["output_data"]
        if blob:
            return {"data": bytes(blob), "mime": row["output_mime"] or "application/octet-stream", "filename": row["output_filename"] or "media"}
        if row["kind"] == "stt" and row["input_audio"]:
            return {"data": bytes(row["input_audio"]), "mime": row["input_mime"] or "audio/webm", "filename": row["input_filename"] or "recording.webm"}
        return None

    def _binding(self, kind: str) -> tuple[str | None, dict | None]:
        binding = (self.repo.get_settings() or {}).get("chatMedia") or {}
        cid = binding.get(BINDING_KEYS[kind]) or None
        if not cid:
            return None, None
        config = self.repo.get_config(str(cid))
        return str(cid), config

    def create_job(self, data: Any) -> dict:
        if not isinstance(data, dict):
            raise ChatMediaError("request body must be an object")
        sid = str(data.get("sessionId") or "")
        if not sid or not self.repo.get_session(sid):
            raise ChatMediaError("会话不存在", 404, "session_not_found")
        kind = str(data.get("kind") or "").strip().lower()
        if kind not in BINDING_KEYS:
            raise ChatMediaError("kind must be image, tts or stt")
        automation = str(data.get("automation") or "")
        if automation:
            expected = {"illustrate": "image", "narrate": "tts"}.get(automation)
            if not expected or expected != kind:
                raise ChatMediaError("自动媒体策略与任务类型不匹配", 400, "automation_kind_mismatch")
            cfg_auto = (self.repo.get_settings() or {}).get("chatAutomation") or {}
            if not cfg_auto.get("autoIllustrate" if automation == "illustrate" else "autoNarrate"):
                raise ChatMediaError("该自动媒体策略当前已关闭", 403, "automation_disabled")
        explicit_cfg = data.get("configId")
        if explicit_cfg:
            cfg = self.repo.get_config(str(explicit_cfg))
            if not cfg or cfg.get("kind") != kind or not cfg.get("valid"):
                raise ChatMediaError("所选模型配置与任务类型不匹配或不可用")
            cfg_id, cfg_name = str(cfg["id"]), str(cfg.get("name") or "")
        else:
            cfg_id, cfg = self._binding(kind)
            if not cfg or cfg.get("kind") != kind or not cfg.get("valid"):
                raise ChatMediaError(f"尚未为对话绑定可用的{'生图' if kind == 'image' else '语音转文字' if kind == 'stt' else '文字转语音'}配置，请先在对话后台上方绑定模型。", 400, "media_binding_missing")
            cfg_name = str(cfg.get("name") or "")
        params: dict[str, Any] = {}
        prompt = ""; audio = None; input_mime = ""; filename = ""
        if kind == "image":
            prompt = str(data.get("prompt") or "").strip()
            if not prompt: raise ChatMediaError("请填写生图描述")
            if len(prompt) > MAX_PROMPT: raise ChatMediaError(f"生图描述最多 {MAX_PROMPT} 字符")
            for key in ("size", "quality", "style"):
                if data.get(key) not in (None, ""): params[key] = str(data[key])[:80]
        elif kind == "tts":
            prompt = str(data.get("text") or "").strip()
            if not prompt: raise ChatMediaError("需要朗读的文字不能为空")
            if len(prompt) > MAX_TTS: raise ChatMediaError(f"单次朗读最多 {MAX_TTS} 字符")
            if data.get("voice"): params["voice"] = str(data["voice"])[:80]
        else:
            encoded = data.get("audioBase64")
            if not isinstance(encoded, str) or not encoded: raise ChatMediaError("请上传录音内容")
            if encoded.strip().startswith("data:"):
                head, encoded = encoded.split(",", 1) if "," in encoded else ("", "")
                m = re.match(r"data:([^;]+)", head or "")
                input_mime = (m.group(1) if m else "").lower()
            try:
                audio = base64.b64decode(re.sub(r"\s+", "", encoded), validate=True)
            except (binascii.Error, ValueError):
                raise ChatMediaError("录音编码无效")
            if not audio or len(audio) > MAX_AUDIO: raise ChatMediaError("录音大小需在 1 字节到 24 MB 之间")
            input_mime = str(data.get("mimeType") or input_mime or "audio/webm").split(";", 1)[0].strip().lower()
            if not input_mime.startswith("audio/") and input_mime != "video/webm": raise ChatMediaError("仅支持音频录音输入")
            filename = re.sub(r"[\x00-\x1f/\\]", "_", str(data.get("filename") or ("recording." + AUDIO_EXT.get(input_mime, "webm"))))[:120]
            params["language"] = str(data.get("language") or "")[:24]
        msg_id = data.get("messageId")
        msg_role = None
        if msg_id:
            with closing(connect(self.db_path)) as conn:
                source_row = conn.execute("SELECT role FROM messages WHERE session_id=? AND id=?", (sid, str(msg_id))).fetchone()
            if not source_row:
                raise ChatMediaError("来源消息不存在", 404, "message_not_found")
            msg_role = source_row["role"]
            msg_id = str(msg_id)
        else:
            msg_id = None
        if kind == "tts" and not msg_id:
            raise ChatMediaError("朗读任务必须关联已保存的消息", 400, "message_required")
        if automation:
            if not msg_id:
                raise ChatMediaError("自动媒体任务必须关联已保存的来源消息", 400, "automation_source_missing")
            params["automation"] = automation
            auto_cfg = (self.repo.get_settings() or {}).get("chatAutomation") or {}
            with closing(connect(self.db_path)) as conn:
                existing = conn.execute(self._JOB_SELECT + "WHERE j.session_id=? AND j.message_id=? AND j.kind=? AND json_extract(j.params_json,'$.automation')=? ORDER BY j.created_at LIMIT 1", (sid, msg_id, kind, automation)).fetchone()
                if existing:
                    return self._public(existing)
                used = conn.execute("SELECT COUNT(*) AS c, MAX(created_at) AS last FROM chat_media_jobs WHERE session_id=? AND json_extract(params_json,'$.automation')=?", (sid, automation)).fetchone()
                max_key = "maxAutoImagesPerSession" if automation == "illustrate" else "maxAutoSpeechPerSession"
                try: budget = max(0, min(int(auto_cfg.get(max_key, 6 if automation == "illustrate" else 20)), 100))
                except (TypeError, ValueError): budget = 6 if automation == "illustrate" else 20
                if int(used["c"] or 0) >= budget:
                    raise ChatMediaError("本会话自动媒体次数预算已用尽", 429, "automation_budget_exhausted")
                if automation == "illustrate":
                    try: interval = max(0, min(int(auto_cfg.get("autoImageMinIntervalSeconds", 30)), 3600))
                    except (TypeError, ValueError): interval = 30
                    if used["last"] and interval:
                        try:
                            last = datetime.fromisoformat(str(used["last"]))
                            if datetime.now(last.tzinfo) - last < timedelta(seconds=interval):
                                raise ChatMediaError("自动配图冷却中，本次不重复生成", 429, "automation_cooldown")
                        except ChatMediaError: raise
                        except Exception: pass
        job_id = new_id("cmedia"); now = now_iso()
        max_attempts = 1 if kind == "stt" else 3
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                plan = blocks.plan_block(conn, job_id=job_id, sid=sid, kind=kind, message_id=msg_id, message_role=msg_role, turn_id=data.get("turnId"), raw_placement=data.get("placement"), now=now)
                if plan is not None:
                    params["placement"] = plan["placement"]
                conn.execute("INSERT INTO chat_media_jobs(id,session_id,message_id,kind,status,config_id,config_name,model,prompt,params_json,input_audio,input_mime,input_filename,attempts,max_attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                             (job_id, sid, msg_id, kind, "pending", cfg_id, cfg_name, str(cfg.get("resolved", {}).get("model") or cfg.get("model") or ""), prompt, json.dumps(params, ensure_ascii=False), sqlite3.Binary(audio) if audio else None, input_mime, filename, 0, max_attempts, now, now))
                if plan is not None:
                    blocks.insert_block(conn, plan["fields"])
        self.wake()
        return self.get_job(job_id) or {}

    def _claim(self):
        now = time.time(); token = "lease-" + uuid.uuid4().hex[:16]
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                row = conn.execute("SELECT * FROM chat_media_jobs WHERE status='pending' OR (status='generating' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?) ORDER BY created_at, rowid LIMIT 1", (now,)).fetchone()
                if not row:
                    return None
                if row["status"] == "generating" and int(row["attempts"] or 0) >= int(row["max_attempts"] or 3):
                    conn.execute("UPDATE chat_media_jobs SET status='failed', error='任务在生成中断，已达到最大重试次数', lease_token=NULL, lease_expires_at=NULL, updated_at=?, completed_at=? WHERE id=? AND status='generating'", (now_iso(), now_iso(), row["id"]))
                    return self._claim()
                attempts = int(row["attempts"] or 0) + 1
                conn.execute("UPDATE chat_media_jobs SET status='generating', attempts=?, lease_token=?, lease_expires_at=?, updated_at=? WHERE id=? AND status=? AND attempts=?",
                             (attempts, token, now + self.lease_seconds, now_iso(), row["id"], row["status"], row["attempts"]))
                claimed = conn.execute("SELECT * FROM chat_media_jobs WHERE id=?", (row["id"],)).fetchone()
                return claimed if claimed and claimed["lease_token"] == token else None

    def _finish(self, row, token: str, **values):
        fields = {"updated_at": now_iso(), **values}
        assignments = ", ".join(f"{k}=?" for k in fields)
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                cur = conn.execute(f"UPDATE chat_media_jobs SET {assignments} WHERE id=? AND status='generating' AND attempts=? AND lease_token=? AND lease_expires_at>?", (*fields.values(), row["id"], row["attempts"], token, time.time()))
                return cur.rowcount == 1

    def process_next(self) -> bool:
        row = self._claim()
        if not row:
            return False
        token = row["lease_token"]
        try:
            params = _loads(row["params_json"], {})
            if row["kind"] == "image":
                result = mr.invoke_model(self.repo, row["config_id"], "image", {"prompt": row["prompt"], **params})
                images = result.get("images") or []
                first = next((i for i in images if isinstance(i, dict) and isinstance(i.get("b64_json"), str)), None)
                if not first: raise ChatMediaError("生图模型未返回可保存的 b64_json 图片", 502)
                raw = base64.b64decode(first["b64_json"], validate=True)
                if not raw or len(raw) > 32 * 1024 * 1024: raise ChatMediaError("生图结果为空或超过 32 MB", 502)
                mime = str(first.get("mime") or "image/png"); ext = mime.split("/")[-1].replace("jpeg", "jpg")
                self._finish(row, token, status="ready", output_data=sqlite3.Binary(raw), output_mime=mime, output_filename=f"generated-{row['id'][-6:]}.{ext}", result_json=json.dumps({"revisedPrompt": result.get("revisedPrompt") or "", "generatedAt": now_iso()}, ensure_ascii=False), error="", completed_at=now_iso(), lease_token=None, lease_expires_at=None)
            elif row["kind"] == "tts":
                payload = {"input": row["prompt"]}
                if params.get("voice"): payload["voice"] = params["voice"]
                result = mr.invoke_model(self.repo, row["config_id"], "tts", payload)
                raw = base64.b64decode(result["audioBase64"], validate=True)
                mime = str(result.get("mime") or "audio/mpeg"); fmt = str(result.get("format") or "mp3")
                self._finish(row, token, status="ready", output_data=sqlite3.Binary(raw), output_mime=mime, output_filename=f"speech-{row['id'][-6:]}.{fmt}", result_json=json.dumps({"model": result.get("model"), "format": fmt}, ensure_ascii=False), error="", completed_at=now_iso(), lease_token=None, lease_expires_at=None)
            else:
                payload = {"audioBase64": base64.b64encode(bytes(row["input_audio"] or b"")).decode("ascii"), "filename": row["input_filename"] or "recording.webm", "mimeType": row["input_mime"] or "audio/webm"}
                if params.get("language"): payload["language"] = params["language"]
                result = mr.invoke_model(self.repo, row["config_id"], "stt", payload)
                self._finish(row, token, status="ready", transcript=str(result.get("text") or ""), result_json=json.dumps({"segments": result.get("segments") or [], "model": result.get("model"), "latencyMs": result.get("latencyMs")}, ensure_ascii=False), error="", completed_at=now_iso(), lease_token=None, lease_expires_at=None)
        except Exception as exc:
            error = _error_text(exc)
            attempts = int(row["attempts"] or 0); max_attempts = int(row["max_attempts"] or 3)
            if attempts < max_attempts:
                self._finish(row, token, status="pending", error=error, lease_token=None, lease_expires_at=None)
            else:
                self._finish(row, token, status="failed", error=error, completed_at=now_iso(), lease_token=None, lease_expires_at=None)
        return True

    def _run(self):
        while not self._stop.is_set():
            try:
                worked = self.process_next()
            except Exception:
                worked = False
            if worked:
                continue
            self._wake.wait(self.poll_seconds); self._wake.clear()

    def retry(self, job_id: str) -> dict:
        row = self._row(job_id)
        if not row: raise ChatMediaError("媒体任务不存在", 404, "media_not_found")
        if row["status"] not in ("failed", "cancelled"): raise ChatMediaError("只有失败或已取消的任务可以重试")
        with closing(connect(self.db_path)) as conn:
            with transaction(conn): conn.execute("UPDATE chat_media_jobs SET status='pending', attempts=0, error='', result_json='{}', transcript='', completed_at=NULL, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?", (now_iso(), row["id"]))
        self.wake(); return self.get_job(job_id) or {}

    def cancel(self, job_id: str) -> dict:
        row = self._row(job_id)
        if not row: raise ChatMediaError("媒体任务不存在", 404, "media_not_found")
        if row["status"] not in ("pending", "generating"): raise ChatMediaError("只有等待中或生成中的任务可以取消")
        with closing(connect(self.db_path)) as conn:
            with transaction(conn): conn.execute("UPDATE chat_media_jobs SET status='cancelled', error='已取消', completed_at=?, updated_at=? WHERE id=? AND status IN ('pending','generating')", (now_iso(), now_iso(), row["id"]))
        return self.get_job(job_id) or {}
