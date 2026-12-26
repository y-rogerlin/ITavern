#!/usr/bin/env python3
"""Real multi-process acceptance for Stage memory embedding outbox leases (v2.4.0 audit F2).

Each worker is an independent Python OS subprocess with its own SQLite connection to the same
temporary Stage database. Embedding calls are replaced with deterministic in-process fakes; a
file-backed clock passed through the existing StageMemoryService(clock=..., lease_seconds=...)
constructor makes lease expiry deterministic without sleeping or touching production code/data.

Acceptance scenarios:
  1. Two workers released together claim disjoint batches; no job is handed to both.
  2. Worker A claims and stalls; worker B is blocked while A's lease is live, then reclaims after expiry.
  3. A's stale success/failure (after B's newer claim) cannot overwrite B's claim or stored vector.
  4. Three workers are killed while holding successive leases; the exhausted lease retires as failed
     without any further upstream dispatch.

Usage: python tools/audit-vector-multiprocess-test.py
"""
from __future__ import annotations

import argparse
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
from backend.stage.memory import StageMemoryService, unpack_vector  # noqa: E402
from backend.stage.store import StageStore  # noqa: E402
from backend.stage.world import initial_world  # noqa: E402

SCRIPT = Path(__file__).resolve()
LEASE_SECONDS = 2.0
CLOCK_START = 1000.0
AXIS = {"A": 0, "B": 1, "C": 2, "D": 3}
DIMS = 4


def vector_for(worker: str, dims: int = DIMS) -> list[float]:
    vec = [0.0] * dims
    vec[AXIS.get(str(worker or "")[:1].upper(), 0) % dims] = 1.0
    return vec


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


# --------------------------------------------------------------------------- child worker process
def worker_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="audit vector outbox lease worker (child process)")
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

    service = StageMemoryService(store, repo, lease_seconds=float(args.lease), clock=read_clock)
    state: dict = {"calls": [], "call_index": 0}

    def fake_invoke(_repo, _config_id, kind, payload):
        if kind != "embedding":
            raise AssertionError(f"unexpected model kind {kind}")
        idx = int(state["call_index"]); state["call_index"] = idx + 1
        calls = state["calls"] or [{}]
        behavior = dict(calls[idx] if idx < len(calls) else calls[-1])
        inputs = [str(x) for x in (payload.get("input") or [])]
        release = str(behavior.get("release") or "")
        emit({"event": "invoke", "pid": os.getpid(), "name": args.name, "call": idx, "inputs": inputs,
              "stalling": bool(release), "willFail": bool(behavior.get("fail")), "clock": read_clock()})
        if release:
            wait_for_path(Path(release), float(behavior.get("timeout", 30)))
        if behavior.get("fail"):
            raise RuntimeError(f"audit simulated upstream failure from worker {args.name}")
        vec = vector_for(args.name)
        return {"ok": True, "model": "audit-mock", "vectors": [{"embedding": vec} for _ in inputs]}

    mr.invoke_model = fake_invoke
    mr.resolve_config_by_id = lambda _repo, cid: {"configId": cid, "model": "audit-mock"}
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
            state["calls"] = list(cmd.get("calls") or [{}])
            state["call_index"] = 0
            go_file = cmd.get("go_file")
            if go_file:
                emit({"event": "ready", "id": cmd.get("id"), "pid": os.getpid(), "name": args.name})
                wait_for_path(Path(go_file), float(cmd.get("go_timeout", 30)))
            summary = service.process_pending(cmd.get("sid"), int(cmd.get("limit", 16)))
            emit({"event": "result", "id": cmd.get("id"), "pid": os.getpid(), "name": args.name, "summary": summary})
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
        self._out_thread = threading.Thread(target=self._pump_stdout, name=f"audit-reader-{label}-{self.pid}", daemon=True)
        self._err_thread = threading.Thread(target=self._pump_stderr, name=f"audit-stderr-{label}-{self.pid}", daemon=True)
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

    def invokes(self) -> list[dict]:
        return [e for e in self.events if e.get("event") == "invoke"]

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
        self.memory = StageMemoryService(self.store, self.repo)
        self.workers: list[Worker] = []
        embed = self.repo.create_provider({"name": "audit-embed", "kind": "embedding", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-audit-local", "model": "audit-mock", "timeout": 5})
        preset = self.repo.create_preset({"name": "audit-embed-preset", "kind": "embedding", "params": {"encoding_format": "float"}, "prompts": []})
        self.embed_cfg = self.repo.create_config({"name": "audit-embed-config", "modelId": embed["id"], "presetId": preset["id"]})

    def spawn(self, label: str, clock_file: Path, lease_seconds: float = LEASE_SECONDS) -> Worker:
        worker = Worker(label, self.db, clock_file, lease_seconds)
        self.workers.append(worker)
        return worker

    def seed(self, sid: str, contents: list[str]) -> list[str]:
        self.store.create_world_session(sid, "audit vector multiprocess", initial_world(seed=3),
                                        config={"memory": {"embeddingConfigId": self.embed_cfg["id"]}})
        ids = []
        for content in contents:
            ids.append(self.memory.add_memory(sid, {"memoryType": "fact", "content": content, "visibility": "public", "importance": 0.5})["id"])
        return ids

    def read_jobs(self, sid: str) -> list[dict]:
        with closing(connect(self.db)) as conn:
            rows = conn.execute("SELECT memory_id,status,attempts,max_attempts,last_error,lease_token,lease_expires_at FROM stage_memory_jobs WHERE session_id=? ORDER BY rowid", (sid,)).fetchall()
        return [dict(r) for r in rows]

    def read_job(self, mid: str) -> dict:
        with closing(connect(self.db)) as conn:
            row = conn.execute("SELECT memory_id,status,attempts,max_attempts,last_error,lease_token,lease_expires_at FROM stage_memory_jobs WHERE memory_id=?", (mid,)).fetchone()
        require(row is not None, f"job row missing: {mid}")
        return dict(row)

    def read_memory(self, mid: str) -> dict:
        with closing(connect(self.db)) as conn:
            row = conn.execute("SELECT embedding_status,embedding_attempts,embedding_error,embedding,embedding_dimensions FROM stage_memories WHERE id=?", (mid,)).fetchone()
        require(row is not None, f"memory row missing: {mid}")
        blob = row["embedding"]
        return {"status": row["embedding_status"], "attempts": int(row["embedding_attempts"] or 0), "error": row["embedding_error"] or "",
                "hasEmbedding": bool(blob), "vector": unpack_vector(bytes(blob), int(row["embedding_dimensions"] or DIMS)) if blob else None}

    # ---- 1. concurrent claims across two OS processes
    def scenario_concurrent_claims(self) -> dict:
        name = "concurrent-claims"; sid = "audit-mp-race"
        scen = self.dir / name; scen.mkdir()
        contents = [f"并发认领记忆-{i:02d}-钟楼地砖下的钥匙" for i in range(8)]
        ids = self.seed(sid, contents); by_content = dict(zip(contents, ids))
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        go = scen / "go"; rel_a = scen / "release-A"; rel_b = scen / "release-B"
        a = self.spawn("A", clock); b = self.spawn("B", clock)
        try:
            require(a.pid != b.pid, "workers must be distinct OS processes")
            a.send({"op": "process_pending", "id": "race-a", "sid": sid, "limit": 4, "go_file": str(go), "calls": [{"release": str(rel_a), "timeout": 30}]})
            b.send({"op": "process_pending", "id": "race-b", "sid": sid, "limit": 4, "go_file": str(go), "calls": [{"release": str(rel_b), "timeout": 30}]})
            ready_a = a.wait_event("ready", pred=lambda e: e.get("id") == "race-a")
            ready_b = b.wait_event("ready", pred=lambda e: e.get("id") == "race-b")
            require(ready_a["pid"] == a.pid and ready_b["pid"] == b.pid, "ready pid mismatch")
            go.write_text("go", encoding="utf-8")
            inv_a = a.wait_event("invoke", timeout=30); inv_b = b.wait_event("invoke", timeout=30)
            require(inv_a["pid"] == a.pid and inv_b["pid"] == b.pid, "invoke pid mismatch")
            inputs_a, inputs_b = list(inv_a["inputs"]), list(inv_b["inputs"])
            require(len(inputs_a) == 4 and len(inputs_b) == 4, f"each process should claim exactly 4 jobs; got A={len(inputs_a)} B={len(inputs_b)}")
            require(set(inputs_a).isdisjoint(set(inputs_b)), f"same job handed to both workers: {sorted(set(inputs_a) & set(inputs_b))}")
            require(set(inputs_a) | set(inputs_b) == set(contents), "claimed batches must cover every job exactly once")
            ids_a = {by_content[c] for c in inputs_a}; ids_b = {by_content[c] for c in inputs_b}
            rows = self.read_jobs(sid)
            require(len(rows) == 8 and all(r["status"] == "pending" and r["attempts"] == 1 for r in rows), f"both batches should hold live attempt-1 leases: {rows}")
            tokens_a = {r["lease_token"] for r in rows if r["memory_id"] in ids_a}; tokens_b = {r["lease_token"] for r in rows if r["memory_id"] in ids_b}
            require(len(tokens_a) == 4 and len(tokens_b) == 4, f"each worker batch should hold four per-job lease tokens, got {tokens_a} / {tokens_b}")
            require(tokens_a.isdisjoint(tokens_b), f"lease tokens shared across workers: {sorted(tokens_a & tokens_b)}")
            require(all(r["lease_expires_at"] == CLOCK_START + LEASE_SECONDS for r in rows), "unexpected lease expiry")
            token_a, token_b = sorted(tokens_a), sorted(tokens_b)
            rel_a.write_text("release", encoding="utf-8"); rel_b.write_text("release", encoding="utf-8")
            res_a = a.wait_result("race-a", timeout=30)["summary"]; res_b = b.wait_result("race-b", timeout=30)["summary"]
            require((res_a["processed"], res_a["done"], res_a["stale"]) == (4, 4, 0), f"worker A summary unexpected: {res_a}")
            require((res_b["processed"], res_b["done"], res_b["stale"]) == (4, 4, 0), f"worker B summary unexpected: {res_b}")
            for worker, inputs in ((a, inputs_a), (b, inputs_b)):
                expected = vector_for(worker.label)
                for content in inputs:
                    mem = self.read_memory(by_content[content])
                    require((mem["status"], mem["attempts"], mem["hasEmbedding"]) == ("done", 1, True), f"memory not completed once by {worker.label}: {mem}")
                    require(mem["vector"] == expected, f"vector stored by wrong worker for {content!r}: {mem['vector']} != {expected}")
            final = self.read_jobs(sid)
            require(all((r["status"], r["attempts"], r["lease_token"], r["lease_expires_at"], r["last_error"]) == ("done", 1, None, None, "") for r in final), f"final jobs unexpected: {final}")
            return {"pids": {"A": a.pid, "B": b.pid}, "leaseTokens": {a.pid: token_a, b.pid: token_b}, "distinctTokenCount": len(tokens_a | tokens_b), "claimedByPid": {a.pid: len(inputs_a), b.pid: len(inputs_b)},
                    "disjoint": True, "summaries": {"A": res_a, "B": res_b}, "finalAttempts": sorted({r["attempts"] for r in final})}
        finally:
            for path in (rel_a, rel_b):
                path.write_text("cleanup", encoding="utf-8")
            a.close(); b.close()

    # ---- 2/3. expiry reclaim + fencing stale success or stale failure
    def scenario_stale_outcome(self, *, old_fails: bool) -> dict:
        name = "stale-failure" if old_fails else "stale-success"; sid = f"audit-mp-{name}"
        scen = self.dir / name; scen.mkdir()
        content = "钟楼地砖下的旧钥匙" if not old_fails else "厨房里一直没有熄灭的炉火"
        mid = self.seed(sid, [content])[0]
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        rel_a = scen / "release-A"; rel_b = scen / "release-B"
        a = self.spawn("A", clock); b = self.spawn("B", clock)
        try:
            require(a.pid != b.pid, "workers must be distinct OS processes")
            a.send({"op": "process_pending", "id": "a-claim", "sid": sid, "limit": 16, "calls": [{"release": str(rel_a), "fail": old_fails, "timeout": 30}]})
            inv_a = a.wait_event("invoke", timeout=30)
            require(inv_a["pid"] == a.pid and inv_a["inputs"] == [content], f"worker A did not claim/invoke expected job: {inv_a}")
            row_a = self.read_job(mid); token_a = row_a["lease_token"]
            require((row_a["status"], row_a["attempts"], row_a["lease_expires_at"]) == ("pending", 1, CLOCK_START + LEASE_SECONDS) and bool(token_a), f"A claim unexpected: {row_a}")
            # B on a separate OS process/connection must be blocked by A's LIVE lease (no in-process lock shared).
            b.send({"op": "process_pending", "id": "b-live", "sid": sid, "limit": 16, "calls": [{}]})
            res_live = b.wait_result("b-live", timeout=30)["summary"]
            require((res_live["processed"], res_live["done"], res_live["stale"]) == (0, 0, 0), f"B touched live lease: {res_live}")
            require(b.invokes() == [], f"B dispatched upstream despite live lease: {b.invokes()}")
            require((row_a["status"], row_a["attempts"]) == ("pending", 1), "live lease changed unexpectedly")
            # Advance shared clock past expiry: B reclaims with a fresh token and incremented attempt.
            write_clock(clock, CLOCK_START + 3.0)
            b.send({"op": "process_pending", "id": "b-reclaim", "sid": sid, "limit": 16, "calls": [{"release": str(rel_b), "timeout": 30}]})
            inv_b = b.wait_event("invoke", timeout=30)
            require(inv_b["pid"] == b.pid and inv_b["inputs"] == [content], f"worker B did not reclaim expired lease: {inv_b}")
            row_b = self.read_job(mid); token_b = row_b["lease_token"]
            require(token_b != token_a and bool(token_b), f"reclaim token not fresh: A={token_a} B={token_b}")
            require((row_b["status"], row_b["attempts"], row_b["lease_expires_at"]) == ("pending", 2, CLOCK_START + 5.0), f"B claim unexpected: {row_b}")
            mem_b = self.read_memory(mid)
            require((mem_b["status"], mem_b["attempts"], mem_b["hasEmbedding"], mem_b["error"]) == ("pending", 2, False, ""), f"memory during B claim unexpected: {mem_b}")
            # A returns late while B still owns the newer claim: stale completion/failure must be fenced.
            rel_a.write_text("release", encoding="utf-8")
            res_a = a.wait_result("a-claim", timeout=30)["summary"]
            require((res_a["done"], res_a["stale"], res_a["retry"], res_a["failed"]) == (0, 1, 0, 0), f"stale A outcome not rejected: {res_a}")
            row_after_a = self.read_job(mid)
            require((row_after_a["status"], row_after_a["attempts"], row_after_a["lease_token"], row_after_a["lease_expires_at"], row_after_a["last_error"]) == ("pending", 2, token_b, CLOCK_START + 5.0, ""), f"A overwrote B's claim: {row_after_a}")
            mem_after_a = self.read_memory(mid)
            require((mem_after_a["status"], mem_after_a["attempts"], mem_after_a["hasEmbedding"], mem_after_a["error"]) == ("pending", 2, False, ""), f"A overwrote B's memory state: {mem_after_a}")
            # B now finishes normally; only B's vector/result may be stored.
            rel_b.write_text("release", encoding="utf-8")
            res_b = b.wait_result("b-reclaim", timeout=30)["summary"]
            require((res_b["done"], res_b["stale"], res_b["retry"], res_b["failed"]) == (1, 0, 0, 0), f"B completion unexpected: {res_b}")
            final = self.read_job(mid)
            require((final["status"], final["attempts"], final["lease_token"], final["lease_expires_at"], final["last_error"]) == ("done", 2, None, None, ""), f"final job unexpected: {final}")
            mem_final = self.read_memory(mid)
            require((mem_final["status"], mem_final["attempts"], mem_final["hasEmbedding"], mem_final["error"]) == ("done", 2, True, ""), f"final memory unexpected: {mem_final}")
            require(mem_final["vector"] == vector_for("B"), f"stale A vector leaked or B vector missing: {mem_final['vector']}")
            return {"pids": {"A": a.pid, "B": b.pid}, "oldOutcome": "failure" if old_fails else "success", "tokenA": token_a, "tokenB": token_b,
                    "liveLeaseB": res_live, "staleA": res_a, "newerB": res_b, "finalJob": {k: final[k] for k in ("status", "attempts", "lease_token", "lease_expires_at", "last_error")},
                    "finalVector": mem_final["vector"]}
        finally:
            for path in (rel_a, rel_b):
                path.write_text("cleanup", encoding="utf-8")
            a.close(); b.close()

    # ---- 4. crashed workers at attempt limit: expire -> failed, never redispatch
    def scenario_exhausted_lease(self) -> dict:
        name = "exhausted-lease"; sid = "audit-mp-exhausted"
        scen = self.dir / name; scen.mkdir()
        content = "钟楼的旧钟已经停摆"
        mid = self.seed(sid, [content])[0]
        clock = scen / "clock.txt"; write_clock(clock, CLOCK_START)
        victims: list[dict] = []
        try:
            last_token = None
            for attempt in (1, 2, 3):
                now = CLOCK_START + 3.0 * (attempt - 1)
                write_clock(clock, now)
                w = self.spawn(f"X{attempt}", clock)
                w.send({"op": "process_pending", "id": f"crash-{attempt}", "sid": sid, "limit": 16, "calls": [{"release": str(scen / f'never-{attempt}'), "fail": True, "timeout": 30}]})
                inv = w.wait_event("invoke", timeout=30)
                require(inv["pid"] == w.pid and inv["inputs"] == [content], f"lease holder {attempt} did not invoke: {inv}")
                row = self.read_job(mid)
                require(row["status"] in ("pending", "retry") and row["attempts"] == attempt, f"attempt {attempt} claim unexpected: {row}")
                require(bool(row["lease_token"]) and row["lease_token"] != last_token, f"attempt {attempt} did not mint fresh token: {row}")
                require(row["lease_expires_at"] == now + LEASE_SECONDS, f"attempt {attempt} expiry unexpected: {row}")
                last_token = row["lease_token"]; token = row["lease_token"]
                rc = w.kill()  # real OS process death while holding the lease (no completion/failure written)
                require(rc is not None and w.proc.poll() is not None, f"could not kill lease holder pid={w.pid}")
                persisted = self.read_job(mid)
                require((persisted["status"], persisted["attempts"], persisted["lease_token"]) == (row["status"], attempt, token), f"crashed lease not persisted for attempt {attempt}: {persisted}")
                victims.append({"attempt": attempt, "pid": w.pid, "exitCode": rc, "token": token, "expiresAt": row["lease_expires_at"]})
            # After the third crash the lease is expired AND attempts == max_attempts: must retire, not call upstream.
            retire_clock = CLOCK_START + 9.0
            write_clock(clock, retire_clock)
            d = self.spawn("D", clock)
            d.send({"op": "process_pending", "id": "retire", "sid": sid, "limit": 16, "calls": [{}]})
            res_d = d.wait_result("retire", timeout=30)["summary"]
            require((res_d["processed"], res_d["failed"], res_d["done"], res_d["stale"], res_d["retry"]) == (1, 1, 0, 0, 0), f"retirement summary unexpected: {res_d}")
            require(d.invokes() == [], f"exhausted expired lease was redispatched upstream: {d.invokes()}")
            row = self.read_job(mid)
            require((row["status"], row["attempts"], row["lease_token"], row["lease_expires_at"]) == ("failed", 3, None, None), f"retired job unexpected: {row}")
            require("租约过期" in row["last_error"], f"retirement reason missing: {row['last_error']}")
            mem = self.read_memory(mid)
            require((mem["status"], mem["attempts"], mem["hasEmbedding"]) == ("failed", 3, False) and "租约过期" in mem["error"], f"retired memory unexpected: {mem}")
            # A second pass from the same worker process finds nothing claimable.
            d.send({"op": "process_pending", "id": "retire-again", "sid": sid, "limit": 16, "calls": [{}]})
            res_again = d.wait_result("retire-again", timeout=30)["summary"]
            require((res_again["processed"], res_again["done"], res_again["failed"]) == (0, 0, 0), f"retired job redelivered: {res_again}")
            require(len(d.invokes()) == 0, "no upstream call allowed after retirement")
            final = self.read_job(mid)
            require((final["status"], final["attempts"], final["lease_token"]) == ("failed", 3, None), f"retired state mutated: {final}")
            return {"crashedWorkers": victims, "retirePid": d.pid, "retireClock": retire_clock, "retireSummary": res_d, "secondPass": res_again,
                    "retireInvokes": len(d.invokes()), "finalJob": {k: final[k] for k in ("status", "attempts", "lease_token", "lease_expires_at", "last_error")}}
        finally:
            for w in self.workers:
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
    with tempfile.TemporaryDirectory(prefix="itaven-vector-mp-") as td:
        audit = Audit(Path(td))
        report: dict = {"ok": False, "workspaceVersion": None, "tempDb": str(audit.db), "leaseSeconds": LEASE_SECONDS, "scenarios": []}
        try:
            for label, runner in (
                ("concurrent-claims", audit.scenario_concurrent_claims),
                ("stale-success", lambda: audit.scenario_stale_outcome(old_fails=False)),
                ("stale-failure", lambda: audit.scenario_stale_outcome(old_fails=True)),
                ("exhausted-lease", audit.scenario_exhausted_lease),
            ):
                print(f"[scenario] {label}", flush=True)
                evidence = runner()
                entry = {"scenario": label, **evidence}
                report["scenarios"].append(entry)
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
