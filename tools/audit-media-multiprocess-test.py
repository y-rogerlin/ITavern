#!/usr/bin/env python3
"""Real multi-process acceptance for Stage media generation leases (v2.4.0 audit).

Each worker is an independent Python OS subprocess with its own SQLite connection to the same
temporary Stage database. Upstream image calls are replaced with deterministic in-process fakes;
a file-backed clock and a short lease are injected through the existing
StageMediaService(store, repo, lease_seconds=..., clock=...) constructor.

Scenarios:
  1. Two workers released together claim disjoint pending media jobs and call upstream once each.
  2. A holds an expired generating lease; B reclaims it. A's late success/failure is rejected both
     while B is still generating and after B has already stored its newer ready bytes.
  3. Repeated upstream timeouts stop at max_attempts and never redispatch.
  4. Two workers are killed while holding successive expired leases; the exhausted row is retired
     failed without another upstream call, and a second pass is a no-op.

Usage: python tools/audit-media-multiprocess-test.py
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from collections import deque
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import plugins.stage.tests  # noqa: E402,F401  (registers plugins/stage/backend on backend.__path__)
from backend.database.connection import connect  # noqa: E402
from backend.database.repo import Repo  # noqa: E402
from backend.services import model_runtime as mr  # noqa: E402
from backend.stage.media import StageMediaService  # noqa: E402
from backend.stage.store import StageStore  # noqa: E402
from backend.stage.world import initial_world  # noqa: E402

SCRIPT = Path(__file__).resolve()
LEASE_SECONDS = 2.0
CLOCK_START = 1000.0
INTERRUPTED = "服务重启中断了媒体任务"
PNG_HEADER = b"\x89PNG\r\n\x1a\n"


def image_text(worker: str, prompt: str) -> str:
    return f"audit-media:{worker}:{prompt}"


def image_bytes(worker: str, prompt: str) -> bytes:
    return PNG_HEADER + image_text(worker, prompt).encode("utf-8")


def wait_for_path(path: Path, timeout: float) -> None:
    deadline = time.monotonic() + float(timeout)
    while not path.exists():
        if time.monotonic() > deadline:
            raise TimeoutError(f"timed out waiting for {path}")
        time.sleep(0.005)


def write_clock(path: Path, value: float) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(f"{float(value):.6f}\n", encoding="utf-8")
    os.replace(tmp, path)


def require(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def sha(data: bytes | None) -> str | None:
    return hashlib.sha256(data).hexdigest()[:16] if data else None


# --------------------------------------------------------------------------- child worker process
def worker_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="audit media lease worker (child process)")
    parser.add_argument("--worker", action="store_true", required=True)
    parser.add_argument("--db", required=True)
    parser.add_argument("--clock", required=True)
    parser.add_argument("--lease", required=True, type=float)
    parser.add_argument("--name", required=True)
    args = parser.parse_args(argv)

    def emit(event: dict) -> None:
        sys.stdout.write(json.dumps(event, ensure_ascii=True) + "\n")
        sys.stdout.flush()

    repo = Repo(args.db)
    store = StageStore(args.db)
    clock_path = Path(args.clock)

    def read_clock() -> float:
        return float(clock_path.read_text(encoding="utf-8").strip())

    service = StageMediaService(store, repo, lease_seconds=float(args.lease), clock=read_clock)
    state: dict = {"calls": [], "call_index": 0, "command": None}

    def fake_invoke(_repo, _config_id, kind, payload):
        if kind != "image":
            raise AssertionError(f"unexpected model kind {kind}")
        idx = int(state["call_index"]); state["call_index"] = idx + 1
        calls = state["calls"] or [{}]
        behavior = dict(calls[idx] if idx < len(calls) else calls[-1])
        prompt = str(payload.get("prompt") or "")
        release = str(behavior.get("release") or "")
        emit({"event": "invoke", "pid": os.getpid(), "name": args.name, "command": state["command"], "call": idx,
              "prompt": prompt, "stalling": bool(release), "willFail": bool(behavior.get("fail")), "clock": read_clock()})
        if release:
            wait_for_path(Path(release), float(behavior.get("timeout", 30)))
        if behavior.get("fail"):
            return {"ok": False, "error": f"audit simulated upstream timeout from worker {args.name}", "status": 504, "latencyMs": 1}
        blob = image_bytes(args.name, prompt)
        return {"ok": True, "model": "audit-mock-image", "latencyMs": 3, "images": [{"b64_json": base64.b64encode(blob).decode("ascii"), "mime": "image/png", "format": "png"}]}

    mr.invoke_model = fake_invoke
    emit({"event": "boot", "pid": os.getpid(), "name": args.name, "clock": read_clock(), "leaseSeconds": float(args.lease)})
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        cmd = None
        try:
            cmd = json.loads(raw)
            op = cmd.get("op")
            if op == "exit":
                break
            if op != "process_pending":
                emit({"event": "error", "pid": os.getpid(), "name": args.name, "id": cmd.get("id"), "error": f"unknown op {op}"})
                continue
            state["calls"] = list(cmd.get("calls") or [{}]); state["call_index"] = 0; state["command"] = cmd.get("id")
            go_file = cmd.get("go_file")
            if go_file:
                emit({"event": "ready", "id": cmd.get("id"), "pid": os.getpid(), "name": args.name})
                wait_for_path(Path(go_file), float(cmd.get("go_timeout", 30)))
            summary = service.process_pending(cmd.get("sid"), int(cmd.get("limit", 4)))
            emit({"event": "result", "id": cmd.get("id"), "pid": os.getpid(), "name": args.name, "summary": {k: v for k, v in summary.items() if k != "assets"}})
        except BaseException as exc:  # surface child failures to the orchestrator
            emit({"event": "error", "pid": os.getpid(), "name": args.name, "id": cmd.get("id") if isinstance(cmd, dict) else None, "error": repr(exc)})
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
    return 0


# --------------------------------------------------------------------------- parent-side process handle
class Worker:
    def __init__(self, label: str, db_path: Path, clock_file: Path, lease_seconds: float):
        self.label = label
        self._pending: deque = deque()
        self._queue: "queue.Queue[dict]" = queue.Queue()
        self.events: list[dict] = []
        self.stderr: list[str] = []
        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUNBUFFERED"] = "1"
        self.proc = subprocess.Popen(
            [sys.executable, str(SCRIPT), "--worker", "--db", str(db_path), "--clock", str(clock_file), "--lease", str(lease_seconds), "--name", label],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1, cwd=str(ROOT), env=env,
        )
        self.pid = int(self.proc.pid or 0)
        self._out_thread = threading.Thread(target=self._pump_stdout, name=f"audit-media-reader-{label}-{self.pid}", daemon=True)
        self._err_thread = threading.Thread(target=self._pump_stderr, name=f"audit-media-stderr-{label}-{self.pid}", daemon=True)
        self._out_thread.start(); self._err_thread.start()
        self.boot = self.wait_event("boot", timeout=30)
        require(int(self.boot.get("pid") or 0) == self.pid, "child boot pid mismatch")
        require(self.boot.get("name") == label, "child boot label mismatch")

    def _pump_stdout(self) -> None:
        try:
            for line in self.proc.stdout:  # type: ignore[union-attr]
                line = line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except Exception:
                    event = {"event": "nonjson", "line": line}
                self.events.append(event)
                self._queue.put(event)
        except Exception as exc:
            self.stderr.append(f"stdout reader error: {exc!r}")

    def _pump_stderr(self) -> None:
        try:
            for line in self.proc.stderr:  # type: ignore[union-attr]
                self.stderr.append(line.rstrip())
        except Exception:
            pass

    def send(self, command: dict) -> None:
        require(self.proc.poll() is None, f"worker {self.label} pid={self.pid} already exited; stderr={self.stderr[-8:]}")
        try:
            self.proc.stdin.write(json.dumps(command, ensure_ascii=True) + "\n")  # type: ignore[union-attr]
            self.proc.stdin.flush()  # type: ignore[union-attr]
        except Exception as exc:
            raise AssertionError(f"cannot send to worker {self.label} pid={self.pid}: {exc!r}; stderr={self.stderr[-8:]}") from exc

    def wait_event(self, kind: str, *, timeout: float = 30, pred=None) -> dict:
        deadline = time.monotonic() + float(timeout)

        def matches(event: dict) -> bool:
            if event.get("event") == "error":
                raise AssertionError(f"worker {self.label} pid={self.pid} reported error: {event}; stderr={self.stderr[-12:]}")
            return event.get("event") == kind and (pred is None or pred(event))

        while True:
            for i, event in enumerate(self._pending):
                if matches(event):
                    del self._pending[i]
                    return event
            if self.proc.poll() is not None and self._queue.empty():
                self._out_thread.join(timeout=0.3)
                while True:
                    try:
                        self._pending.append(self._queue.get_nowait())
                    except queue.Empty:
                        break
                for i, event in enumerate(self._pending):
                    if matches(event):
                        del self._pending[i]
                        return event
                raise AssertionError(f"worker {self.label} pid={self.pid} exited rc={self.proc.returncode} before '{kind}'; events={list(self._pending)}; stderr={self.stderr[-12:]}")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"timeout waiting '{kind}' from worker {self.label} pid={self.pid}; pending={list(self._pending)}; events={self.events}; stderr={self.stderr[-12:]}")
            try:
                self._pending.append(self._queue.get(timeout=min(0.05, remaining)))
            except queue.Empty:
                pass

    def wait_result(self, command_id: str, *, timeout: float = 30) -> dict:
        event = self.wait_event("result", timeout=timeout, pred=lambda e: e.get("id") == command_id)
        require(int(event.get("pid") or 0) == self.pid, f"result pid mismatch for {self.label}")
        return event

    def invokes(self, command_id: str | None = None) -> list[dict]:
        return [e for e in self.events if e.get("event") == "invoke" and (command_id is None or e.get("command") == command_id)]

    def kill(self) -> int | None:
        if self.proc.poll() is None:
            self.proc.kill()
        try:
            rc = self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill(); rc = self.proc.wait(timeout=5)
        self._join_readers()
        return rc

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                self.send({"op": "exit"})
            except Exception:
                pass
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.kill()
                return
        self._join_readers()

    def _join_readers(self) -> None:
        self._out_thread.join(timeout=3)
        self._err_thread.join(timeout=3)
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except Exception:
            pass


# --------------------------------------------------------------------------- orchestrator / scenarios
class Audit:
    def __init__(self, workdir: Path):
        self.dir = workdir
        self.repo = Repo(self.dir)
        self.repo.init()
        self.store = StageStore(self.repo.db_path)
        self.store.init()
        self.db = Path(self.repo.db_path)
        provider = self.repo.create_provider({"name": "audit-image", "kind": "image", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-audit-local", "model": "audit-mock-image", "timeout": 5})
        preset = self.repo.create_preset({"name": "audit-image-preset", "kind": "image", "params": {"response_format": "b64_json"}, "prompts": []})
        self.image_cfg = self.repo.create_config({"name": "audit-image-config", "modelId": provider["id"], "presetId": preset["id"]})
        self.media = StageMediaService(self.store, self.repo)
        self.workers: list[Worker] = []

    def spawn(self, label: str, clock_file: Path, lease_seconds: float = LEASE_SECONDS) -> Worker:
        worker = Worker(label, self.db, clock_file, lease_seconds)
        self.workers.append(worker)
        return worker

    def seed(self, sid: str, prompts: list[str]) -> dict[str, str]:
        self.store.create_world_session(sid, "audit media multiprocess", initial_world(seed=3))
        assets = {}
        for prompt in prompts:
            asset = self.media.create(sid, {"kind": "image", "purpose": "illustration", "configId": self.image_cfg["id"], "prompt": prompt})
            require(asset["status"] == "pending" and not asset["cached"], f"seed asset unexpected: {asset}")
            assets[prompt] = asset["id"]
        return assets

    def rows(self, sid: str) -> list[dict]:
        with closing(connect(self.db)) as conn:
            found = conn.execute("SELECT id,prompt,status,attempts,max_attempts,error,lease_token,lease_expires_at,bytes,data,mime,updated_at FROM stage_media_assets WHERE session_id=? ORDER BY created_at,rowid", (sid,)).fetchall()
        out = []
        for r in found:
            d = dict(r); blob = d.pop("data")
            raw = bytes(blob) if blob else None
            d["hasData"] = bool(raw); d["dataSha"] = sha(raw); d["dataText"] = raw[len(PNG_HEADER):].decode("utf-8", "replace") if raw and raw.startswith(PNG_HEADER) else None
            out.append(d)
        return out

    def row(self, mid: str) -> dict:
        with closing(connect(self.db)) as conn:
            r = conn.execute("SELECT id,prompt,status,attempts,max_attempts,error,lease_token,lease_expires_at,bytes,data,mime,updated_at FROM stage_media_assets WHERE id=?", (mid,)).fetchone()
        require(r is not None, f"asset row missing: {mid}")
        d = dict(r); blob = d.pop("data")
        raw = bytes(blob) if blob else None
        d["hasData"] = bool(raw); d["dataSha"] = sha(raw); d["dataText"] = raw[len(PNG_HEADER):].decode("utf-8", "replace") if raw and raw.startswith(PNG_HEADER) else None
        return d

    # ---- 1. concurrent disjoint claims across two OS processes
    def scenario_concurrent_claims(self) -> dict:
        name = "concurrent-claims"; sid = "audit-media-mp-race"
        scen = self.dir / name; scen.mkdir()
        prompts = [f"并发认领媒体-{i:02d}-雨夜档案馆" for i in range(6)]
        ids = self.seed(sid, prompts)
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        go = scen / "go"; rel_a = scen / "release-A"; rel_b = scen / "release-B"
        a = self.spawn("A", clock); b = self.spawn("B", clock)
        try:
            require(a.pid != b.pid, "workers must be distinct OS processes")
            a.send({"op": "process_pending", "id": "race-a", "sid": sid, "limit": 3, "go_file": str(go), "calls": [{"release": str(rel_a), "timeout": 30}]})
            b.send({"op": "process_pending", "id": "race-b", "sid": sid, "limit": 3, "go_file": str(go), "calls": [{"release": str(rel_b), "timeout": 30}]})
            ready_a = a.wait_event("ready", pred=lambda e: e.get("id") == "race-a")
            ready_b = b.wait_event("ready", pred=lambda e: e.get("id") == "race-b")
            require(ready_a["pid"] == a.pid and ready_b["pid"] == b.pid, "ready pid mismatch")
            go.write_text("go", encoding="utf-8")
            inv_a = a.wait_event("invoke", timeout=30, pred=lambda e: e.get("command") == "race-a")
            inv_b = b.wait_event("invoke", timeout=30, pred=lambda e: e.get("command") == "race-b")
            require(inv_a["pid"] == a.pid and inv_b["pid"] == b.pid, "invoke pid mismatch")
            require(inv_a["prompt"] != inv_b["prompt"], f"same media job reached both upstreams: {inv_a['prompt']}")
            claimed = self.rows(sid)
            require(len(claimed) == 6 and all((r["status"], r["attempts"], r["lease_expires_at"], r["hasData"]) == ("generating", 1, CLOCK_START + LEASE_SECONDS, False) for r in claimed), f"six live attempt-1 claims expected: {claimed}")
            tokens = [r["lease_token"] for r in claimed]
            require(all(isinstance(t, str) and t for t in tokens) and len(set(tokens)) == 6, f"each claim needs a unique lease token: {tokens}")
            # Let A finish its three while B still holds its three generating leases.
            rel_a.write_text("release", encoding="utf-8")
            res_a = a.wait_result("race-a", timeout=30)["summary"]
            require((res_a["processed"], res_a["ready"], res_a["failed"], res_a["retrying"], res_a["stale"]) == (3, 3, 0, 0, 0), f"worker A summary unexpected: {res_a}")
            invokes_a = a.invokes("race-a"); prompts_a = [e["prompt"] for e in invokes_a if e["pid"] == a.pid]
            require(len(invokes_a) == 3 and len(prompts_a) == 3 and len(set(prompts_a)) == 3, f"worker A upstream calls unexpected: {invokes_a}")
            mid_rows = self.rows(sid)
            ready_rows = [r for r in mid_rows if r["status"] == "ready"]; holding_rows = [r for r in mid_rows if r["status"] == "generating"]
            require(len(ready_rows) == 3 and len(holding_rows) == 3, f"expected 3 ready from A and 3 still held by B: {[(r['prompt'], r['status'], r['attempts']) for r in mid_rows]}")
            require(all((r["attempts"], r["lease_token"] in tokens, r["dataText"] == image_text("A", r["prompt"])) for r in ready_rows), f"A results unexpected: {ready_rows}")
            require(all((r["attempts"], r["lease_token"] in tokens, r["error"] == INTERRUPTED, not r["hasData"]) for r in holding_rows), f"B's live claims were disturbed: {holding_rows}")
            require({r["lease_token"] for r in ready_rows}.isdisjoint({r["lease_token"] for r in holding_rows}), "A and B held overlapping lease tokens")
            require({r["prompt"] for r in ready_rows} == set(prompts_a), "A's ready rows do not match its upstream calls")
            # Now let B finish its disjoint three.
            rel_b.write_text("release", encoding="utf-8")
            res_b = b.wait_result("race-b", timeout=30)["summary"]
            require((res_b["processed"], res_b["ready"], res_b["failed"], res_b["retrying"], res_b["stale"]) == (3, 3, 0, 0, 0), f"worker B summary unexpected: {res_b}")
            invokes_b = b.invokes("race-b"); prompts_b = [e["prompt"] for e in invokes_b if e["pid"] == b.pid]
            require(len(invokes_b) == 3 and len(prompts_b) == 3 and len(set(prompts_b)) == 3, f"worker B upstream calls unexpected: {invokes_b}")
            require(set(prompts_a).isdisjoint(set(prompts_b)), f"overlapping upstream prompts: {sorted(set(prompts_a) & set(prompts_b))}")
            require(set(prompts_a) | set(prompts_b) == set(prompts), "claimed prompts must cover every seeded job exactly once")
            final = self.rows(sid)
            require(len(final) == 6 and all((r["status"], r["attempts"], r["lease_token"], r["lease_expires_at"], r["error"], r["hasData"]) == ("ready", 1, None, None, "", True) for r in final), f"final rows unexpected: {final}")
            owner = {**{p: "A" for p in prompts_a}, **{p: "B" for p in prompts_b}}
            require(all(r["dataText"] == image_text(owner[r["prompt"]], r["prompt"]) for r in final), "stored bytes do not match the claiming worker")
            return {"pids": {"A": a.pid, "B": b.pid}, "leaseTokens": tokens, "claimedByPid": {a.pid: len(prompts_a), b.pid: len(prompts_b)}, "disjoint": True,
                    "upstreamCalls": len(invokes_a) + len(invokes_b), "summaries": {"A": res_a, "B": res_b}, "final":[{"prompt": r["prompt"], "status": r["status"], "attempts": r["attempts"], "bytes": r["bytes"], "sha": r["dataSha"]} for r in final]}
        finally:
            for path in (rel_a, rel_b):
                path.write_text("cleanup", encoding="utf-8")
            a.close(); b.close()

    # ---- 2. expired lease reclaim + fencing stale success/failure
    def scenario_stale_outcome(self, *, old_fails: bool, newer_first: bool) -> dict:
        old = "failure" if old_fails else "success"
        name = f"stale-{old}-" + ("after-newer-ready" if newer_first else "before-newer-finishes")
        sid = "audit-media-mp-" + name.replace("_", "-"); scen = self.dir / name; scen.mkdir()
        prompt = f"租约围栏-{old}-{name}"
        mid = self.seed(sid, [prompt])[prompt]
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        rel_a = scen / "release-A"; rel_b = scen / "release-B"
        a = self.spawn("A", clock); b = self.spawn("B", clock)
        try:
            require(a.pid != b.pid, "workers must be distinct OS processes")
            a.send({"op": "process_pending", "id": "a-claim", "sid": sid, "limit": 4, "calls": [{"release": str(rel_a), "fail": old_fails, "timeout": 30}]})
            inv_a = a.wait_event("invoke", timeout=30, pred=lambda e: e.get("command") == "a-claim")
            require(inv_a["pid"] == a.pid and inv_a["prompt"] == prompt, f"worker A did not claim/invoke expected media job: {inv_a}")
            row_a = self.row(mid); token_a = row_a["lease_token"]
            require((row_a["status"], row_a["attempts"], row_a["lease_expires_at"], row_a["hasData"], row_a["error"]) == ("generating", 1, CLOCK_START + LEASE_SECONDS, False, "") and bool(token_a), f"A claim unexpected: {row_a}")
            # A live lease on another OS process/connection blocks B completely.
            b.send({"op": "process_pending", "id": "b-live", "sid": sid, "limit": 4, "calls": [{}]})
            res_live = b.wait_result("b-live", timeout=30)["summary"]
            require((res_live["processed"], res_live["ready"], res_live["stale"]) == (0, 0, 0), f"B touched live lease: {res_live}")
            require(b.invokes() == [], f"B dispatched upstream despite live lease: {b.invokes()}")
            still_a = self.row(mid)
            require((still_a["status"], still_a["attempts"], still_a["lease_token"], still_a["lease_expires_at"]) == ("generating", 1, token_a, CLOCK_START + LEASE_SECONDS), "live lease changed unexpectedly")
            # Expire A's lease on the shared file clock; B atomically recovers and reclaims in one transaction.
            write_clock(clock, CLOCK_START + 3.0)
            b.send({"op": "process_pending", "id": "b-reclaim", "sid": sid, "limit": 4, "calls": [{"release": str(rel_b), "timeout": 30}]})
            inv_b = b.wait_event("invoke", timeout=30, pred=lambda e: e.get("command") == "b-reclaim")
            require(inv_b["pid"] == b.pid and inv_b["prompt"] == prompt, f"worker B did not reclaim expired media lease: {inv_b}")
            row_b = self.row(mid); token_b = row_b["lease_token"]
            require(token_b != token_a and bool(token_b), f"reclaim token not fresh: A={token_a} B={token_b}")
            require((row_b["status"], row_b["attempts"], row_b["lease_expires_at"], row_b["error"], row_b["hasData"]) == ("generating", 2, CLOCK_START + 5.0, INTERRUPTED, False), f"B reclaim unexpected: {row_b}")
            if not newer_first:
                # A returns late while B still owns the newer claim: neither success nor failure may touch it.
                rel_a.write_text("release", encoding="utf-8")
                res_a = a.wait_result("a-claim", timeout=30)["summary"]
                require((res_a["processed"], res_a["ready"], res_a["failed"], res_a["retrying"], res_a["stale"]) == (1, 0, 0, 0, 1), f"stale A outcome not rejected: {res_a}")
                held = self.row(mid)
                require((held["status"], held["attempts"], held["lease_token"], held["lease_expires_at"], held["error"], held["hasData"]) == ("generating", 2, token_b, CLOCK_START + 5.0, INTERRUPTED, False), f"A overwrote B's in-flight claim: {held}")
                rel_b.write_text("release", encoding="utf-8")
                res_b = b.wait_result("b-reclaim", timeout=30)["summary"]
                require((res_b["processed"], res_b["ready"], res_b["failed"], res_b["retrying"], res_b["stale"]) == (1, 1, 0, 0, 0), f"B completion unexpected: {res_b}")
            else:
                # B stores its newer bytes first; A returns even later and still must not overwrite the ready asset.
                rel_b.write_text("release", encoding="utf-8")
                res_b = b.wait_result("b-reclaim", timeout=30)["summary"]
                require((res_b["processed"], res_b["ready"], res_b["failed"], res_b["retrying"], res_b["stale"]) == (1, 1, 0, 0, 0), f"B completion unexpected: {res_b}")
                ready_b = self.row(mid)
                require((ready_b["status"], ready_b["attempts"], ready_b["lease_token"], ready_b["lease_expires_at"], ready_b["error"], ready_b["hasData"], ready_b["dataText"]) == ("ready", 2, None, None, "", True, image_text("B", prompt)), f"B ready state unexpected: {ready_b}")
                rel_a.write_text("release", encoding="utf-8")
                res_a = a.wait_result("a-claim", timeout=30)["summary"]
                require((res_a["processed"], res_a["ready"], res_a["failed"], res_a["retrying"], res_a["stale"]) == (1, 0, 0, 0, 1), f"late A outcome was not fenced after B success: {res_a}")
            final = self.row(mid)
            require((final["status"], final["attempts"], final["lease_token"], final["lease_expires_at"], final["error"], final["hasData"]) == ("ready", 2, None, None, "", True), f"final asset unexpected: {final}")
            expected = image_text("B", prompt)
            require(final["dataText"] == expected and image_text("A", prompt) != final["dataText"], f"stale A bytes leaked or B bytes missing: {final}")
            content = self.media.content(sid, mid)
            require(content is not None and content[0] == image_bytes("B", prompt) and content[1] == "image/png", "served content is not B's durable file bytes")
            require(len(a.invokes()) == 1 and len(b.invokes()) == 1, "each worker should have exactly one upstream call")
            return {"pids": {"A": a.pid, "B": b.pid}, "oldOutcome": old, "newerFinishedFirst": newer_first, "tokenA": token_a, "tokenB": token_b,
                    "liveLeaseB": res_live, "staleA": res_a, "newerB": res_b, "finalJob": {k: final[k] for k in ("status", "attempts", "lease_token", "lease_expires_at", "error", "bytes", "dataSha")}}
        finally:
            for path in (rel_a, rel_b):
                path.write_text("cleanup", encoding="utf-8")
            a.close(); b.close()

    # ---- 3a. upstream timeouts are bounded by max_attempts
    def scenario_bounded_upstream_failures(self) -> dict:
        name = "bounded-upstream-failures"; sid = "audit-media-mp-bounded-fail"; scen = self.dir / name; scen.mkdir()
        prompt = "上游超时重试必须有界"; mid = self.seed(sid, [prompt])[prompt]
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        workers: list[Worker] = []
        try:
            history = []
            for label, cmd_id in (("F1", "attempt-1"), ("F2", "attempt-2")):
                w = self.spawn(label, clock); workers.append(w)
                w.send({"op": "process_pending", "id": cmd_id, "sid": sid, "limit": 4, "calls": [{"fail": True}]})
                summary = w.wait_result(cmd_id, timeout=30)["summary"]
                row = self.row(mid); history.append({"attempt": row["attempts"], "status": row["status"], "error": row["error"], "leaseToken": row["lease_token"]})
                require(len(w.invokes()) == 1 and w.invokes()[0]["pid"] == w.pid and w.invokes()[0]["prompt"] == prompt, f"{label} did not call upstream exactly once: {w.invokes()}")
                if label == "F1":
                    require((summary["processed"], summary["ready"], summary["failed"], summary["retrying"], summary["stale"]) == (1, 0, 0, 1, 0), f"first timeout summary unexpected: {summary}")
                    require((row["status"], row["attempts"], row["lease_token"], row["lease_expires_at"], row["hasData"]) == ("pending", 1, None, None, False) and "audit simulated upstream timeout" in row["error"], f"first timeout row unexpected: {row}")
                else:
                    require((summary["processed"], summary["ready"], summary["failed"], summary["retrying"], summary["stale"]) == (1, 0, 1, 0, 0), f"second timeout summary unexpected: {summary}")
                    require((row["status"], row["attempts"], row["lease_token"], row["lease_expires_at"], row["hasData"]) == ("failed", 2, None, None, False) and "audit simulated upstream timeout" in row["error"], f"exhausted row unexpected: {row}")
            # A third fresh OS process must find nothing claimable and make no upstream call.
            w3 = self.spawn("F3", clock); workers.append(w3)
            w3.send({"op": "process_pending", "id": "attempt-3", "sid": sid, "limit": 4, "calls": [{}]})
            res_again = w3.wait_result("attempt-3", timeout=30)["summary"]
            require((res_again["processed"], res_again["ready"], res_again["failed"], res_again["retrying"], res_again["stale"]) == (0, 0, 0, 0, 0), f"exhausted job redelivered: {res_again}")
            require(w3.invokes() == [], f"exhausted job called upstream again: {w3.invokes()}")
            final = self.row(mid)
            require((final["status"], final["attempts"], final["lease_token"], final["lease_expires_at"], final["hasData"]) == ("failed", 2, None, None, False) and "audit simulated upstream timeout" in final["error"], f"final failed asset mutated: {final}")
            total_calls = sum(len(w.invokes()) for w in workers)
            require(total_calls == 2 == int(final["max_attempts"]), f"upstream calls not bounded: {total_calls} vs max {final['max_attempts']}")
            return {"pids": [w.pid for w in workers], "maxAttempts": int(final["max_attempts"]), "upstreamCalls": total_calls, "history": history, "thirdPass": res_again, "finalStatus": final["status"]}
        finally:
            for w in workers:
                w.close()

    # ---- 3b. killed lease holders: expiries retire once at the attempt bound
    def scenario_crashed_lease_attempts(self) -> dict:
        name = "crashed-lease-attempts"; sid = "audit-media-mp-crashed-leases"; scen = self.dir / name; scen.mkdir()
        prompt = "持租约进程崩溃后的有界恢复"; mid = self.seed(sid, [prompt])[prompt]
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        victims: list[dict] = []; holder_workers: list[Worker] = []
        last_token = None
        try:
            for attempt in (1, 2):
                now = CLOCK_START + 3.0 * (attempt - 1); write_clock(clock, now)
                w = self.spawn(f"X{attempt}", clock); holder_workers.append(w)
                never = scen / f"never-release-{attempt}"
                w.send({"op": "process_pending", "id": f"crash-{attempt}", "sid": sid, "limit": 4, "calls": [{"release": str(never), "timeout": 30}]})
                inv = w.wait_event("invoke", timeout=30, pred=lambda e: e.get("command") == f"crash-{attempt}")
                require(inv["pid"] == w.pid and inv["prompt"] == prompt, f"lease holder {attempt} pid={w.pid} did not invoke: {inv}")
                row = self.row(mid)
                require((row["status"], row["attempts"], row["lease_token"] is not None, row["lease_expires_at"], row["hasData"]) == ("generating", attempt, True, now + LEASE_SECONDS, False), f"attempt {attempt} claim unexpected: {row}")
                require(row["lease_token"] != last_token, f"attempt {attempt} did not mint a fresh token: {row}")
                token = row["lease_token"]; last_token = token
                rc = w.kill()  # real OS process death while holding the media lease
                require(rc is not None and w.proc.poll() is not None, f"could not kill lease holder pid={w.pid}")
                persisted = self.row(mid)
                require((persisted["status"], persisted["attempts"], persisted["lease_token"], persisted["lease_expires_at"]) == ("generating", attempt, token, now + LEASE_SECONDS), f"crashed lease not persisted for attempt {attempt}: {persisted}")
                victims.append({"attempt": attempt, "pid": w.pid, "exitCode": rc, "leaseToken": token, "leaseExpiresAt": row["lease_expires_at"]})
            # At clock 1003 the second lease (expires 1005) is still live: no recovery or upstream dispatch.
            r = self.spawn("R", clock)
            r.send({"op": "process_pending", "id": "live-check", "sid": sid, "limit": 4, "calls": [{}]})
            live = r.wait_result("live-check", timeout=30)["summary"]
            require((live["processed"], live["ready"], live["failed"], live["retrying"], live["stale"]) == (0, 0, 0, 0, 0) and r.invokes() == [], f"live expired-too-soon lease was touched: {live} / {r.invokes()}")
            held = self.row(mid)
            require((held["status"], held["attempts"], held["lease_token"], held["lease_expires_at"]) == ("generating", 2, last_token, CLOCK_START + 5.0), f"live lease mutated: {held}")
            # Advance past the final lease; the exhausted generating row retires failed, never pending/claimed.
            retire_clock = CLOCK_START + 6.0; write_clock(clock, retire_clock)
            r.send({"op": "process_pending", "id": "retire", "sid": sid, "limit": 4, "calls": [{}]})
            res_retire = r.wait_result("retire", timeout=30)["summary"]
            require((res_retire["processed"], res_retire["ready"], res_retire["failed"], res_retire["retrying"], res_retire["stale"]) == (0, 0, 0, 0, 0), f"exhausted generating rows must not be claimed: {res_retire}")
            require(r.invokes() == [], f"exhausted crashed lease was redispatched upstream: {r.invokes()}")
            final = self.row(mid)
            require((final["status"], final["attempts"], final["lease_token"], final["lease_expires_at"], final["hasData"]) == ("failed", 2, None, None, False), f"retired media asset unexpected: {final}")
            require(INTERRUPTED in final["error"], f"retirement reason missing: {final['error']}")
            # A second pass from the same worker must be a complete no-op.
            r.send({"op": "process_pending", "id": "retire-again", "sid": sid, "limit": 4, "calls": [{}]})
            res_again = r.wait_result("retire-again", timeout=30)["summary"]
            require(all(res_again[k] == 0 for k in ("processed", "ready", "failed", "retrying", "stale")) and r.invokes() == [], f"retired asset redelivered: {res_again}")
            unchanged = self.row(mid)
            require((unchanged["status"], unchanged["attempts"], unchanged["lease_token"], unchanged["lease_expires_at"], unchanged["error"]) == ("failed", 2, None, None, final["error"]), f"retired state mutated: {unchanged}")
            total_calls = sum(len(w.invokes()) for w in holder_workers) + len(r.invokes())
            require(total_calls == 2 == int(final["max_attempts"]), f"crashed-lease upstream calls not bounded: {total_calls} vs max {final['max_attempts']}")
            return {"crashedWorkers": victims, "liveCheckPid": r.pid, "liveCheck": live, "retirePid": r.pid, "retireClock": retire_clock, "retireSummary": res_retire, "secondPass": res_again, "retireInvokes": len(r.invokes()), "upstreamCalls": total_calls, "finalJob": {k: final[k] for k in ("status", "attempts", "lease_token", "lease_expires_at", "error")}}
        finally:
            for w in holder_workers:
                if w.proc.poll() is None:
                    w.kill()

    def cleanup(self) -> None:
        for w in self.workers:
            try:
                if w.proc.poll() is None:
                    w.kill()
                else:
                    w._join_readers()
            except Exception:
                pass


def orchestrator_main() -> int:
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="itaven-media-mp-") as td:
        audit = Audit(Path(td))
        report: dict = {"ok": False, "tempDb": str(audit.db), "orchestratorPid": os.getpid(), "leaseSeconds": LEASE_SECONDS, "scenarios": []}
        try:
            for label, runner in (
                ("concurrent-claims", audit.scenario_concurrent_claims),
                ("stale-success-before-newer-finishes", lambda: audit.scenario_stale_outcome(old_fails=False, newer_first=False)),
                ("stale-failure-before-newer-finishes", lambda: audit.scenario_stale_outcome(old_fails=True, newer_first=False)),
                ("stale-success-after-newer-ready", lambda: audit.scenario_stale_outcome(old_fails=False, newer_first=True)),
                ("stale-failure-after-newer-ready", lambda: audit.scenario_stale_outcome(old_fails=True, newer_first=True)),
                ("bounded-upstream-failures", audit.scenario_bounded_upstream_failures),
                ("crashed-lease-attempts", audit.scenario_crashed_lease_attempts),
            ):
                print(f"[scenario] {label}", flush=True)
                evidence = runner()
                report["scenarios"].append({"scenario": label, **evidence})
                print(f"[PASS] {label} {json.dumps(evidence, ensure_ascii=True, sort_keys=True)}", flush=True)
            report["ok"] = True
            report["elapsedSec"] = round(time.monotonic() - started, 3)
            print("[RESULT] " + json.dumps(report, ensure_ascii=True, sort_keys=True), flush=True)
            return 0
        except BaseException:
            traceback.print_exc()
            print("[RESULT] " + json.dumps({**report, "ok": False, "elapsedSec": round(time.monotonic() - started, 3)}, ensure_ascii=True, sort_keys=True), flush=True)
            return 1
        finally:
            audit.cleanup()


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--worker" in args:
        return worker_main(args)
    return orchestrator_main()


if __name__ == "__main__":
    raise SystemExit(main())
