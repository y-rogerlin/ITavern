#!/usr/bin/env python3
"""Seed a temporary world-stage SQLite data dir with N real canonical tick transactions (narrative + time advancement).
Used by tools/vue-world-perf-test.mjs; never touches production data. Usage: python tools/bench_world_seed.py --data-dir DIR --ticks 5000
"""
from __future__ import annotations
import argparse, json, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path: sys.path.insert(0, str(ROOT))
import backend as _backend
_PLUGIN_BACKEND = str(ROOT / "plugins" / "stage" / "backend")
if _PLUGIN_BACKEND not in _backend.__path__: _backend.__path__.append(_PLUGIN_BACKEND)
from backend.database.repo import Repo, jdumps
from contextlib import closing
from backend.database.connection import connect, transaction
from backend.stage.store import StageStore
from backend.stage.world import initial_world


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--data-dir", required=True); ap.add_argument("--ticks", type=int, default=500); ap.add_argument("--narration-per-tick", type=int, default=19); ap.add_argument("--sid", default="stage-bench-10k"); a = ap.parse_args()
    started = time.perf_counter(); repo = Repo(a.data_dir); repo.init(); store = StageStore(repo.db_path); store.init()
    cast = [{"id": "ba", "name": "沈知微", "location": "loc-main", "initiative": 55, "speed": 50, "goal": "守住档案馆的秘密"}, {"id": "bb", "name": "陆闻舟", "location": "loc-main", "initiative": 45, "speed": 55, "goal": "查明雨夜来客的身份"}]
    world = initial_world(seed=20261224, tick=0, tick_minutes=10, start_label="第1日 20:00", cast=cast, player={"id": "player", "name": "旅人", "location": "loc-main"}, scene={"id": "bench-scene", "title": "万级回放 · 旧港雨夜", "locationName": "旧港档案馆", "description": "一场被完整记录的漫长雨夜。"}, plots=[{"id": "bench-plot", "title": "雨夜密信", "kind": "main", "status": "open"}])
    config = {"title": "万级事件压测场", "engine": "world", "cast": [{"id": "ba", "name": "沈知微", "glyph": "微", "tone": "paper"}, {"id": "bb", "name": "陆闻舟", "glyph": "舟", "tone": "teal"}], "player": {"name": "旅人", "description": ""}, "scene": {"id": "bench-scene", "title": "万级回放 · 旧港雨夜", "location": "旧港档案馆", "timeLabel": "第1日 20:00", "description": "雨声漫过石阶。"}, "runtime": {"engine": "world", "autoPlay": True, "maxAutoBeats": 1, "maxCallsPerBeat": 4, "narratorFallback": True}, "memory": {"topK": 4, "threshold": 0.42}, "media": {}, "resolvedRoutes": {}, "provenance": {}}
    store.create_world_session(a.sid, "万级事件压轴 · 旧港雨夜", world, config=config, extra_state={"usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}, "show": {"createdAt": "2026-01-01T00:00:00+00:00", "beatCount": a.ticks}})
    version = int(world["version"]); current = int(world["tick"])
    for i in range(a.ticks):
        tick_id = f"bench-{i + 1:05d}"; tick = current; store.begin_tick(a.sid, tick_id, base_version=version)
        events = []
        # Each committed tick carries several canonical narrative beats (e.g. multi-beat montage), then one clock advancement. Still real store transactions.
        for j in range(max(1, a.narration_per_tick)):
            beat_no = i * max(1, a.narration_per_tick) + j + 1
            text = f"第 {beat_no} 拍。雨水沿着旧港档案馆的窗棂往下淌，" + ("铜灯的光在潮气里轻轻摇晃，柜台上的信封始终没有署名。" if beat_no % 3 else "她听见楼上的木地板轻响了一声，像有人翻开了很久以前的账册。") + "「雨停之前，我们还有时间吗？」"
            events.append({"type": "narrative.committed", "actorId": "narrator", "worldTick": tick, "causationId": tick_id, "correlationId": "ba", "visibility": "public", "payload": {"tickId": tick_id, "beatId": f"beat-{beat_no:05d}", "text": text, "actorId": "ba" if beat_no % 2 == 0 else "bb", "actorName": "沈知微" if beat_no % 2 == 0 else "陆闻舟", "facts": [f"[沈知微] 守在柜台边（第 {beat_no} 拍）", f"[陆闻舟] 望向窗外的雨（第 {beat_no} 拍）"], "beats": ["character.acted:ba", "character.acted:bb"], "provenance": {"configId": "cfg-benchmark", "configVersion": "bench-v1", "promptVersion": "show.narrator.v1", "schemaVersion": "proposal.v1"}, "fallback": False}})
        events.append({"type": "time.advanced", "actorId": "world", "worldTick": tick + 1, "causationId": tick_id, "visibility": "system", "payload": {"previousTick": tick, "tick": tick + 1, "delta": 1, "minutes": 10, "reason": "simulation"}})
        try:
            res = store.commit_world_tick(a.sid, tick_id, version, events)
        except Exception as exc:
            print(json.dumps({"ok": False, "tick": i, "error": str(exc)}, ensure_ascii=False)); raise
        world = res["world"]; version = int(world["version"]); current = int(world["tick"])
    # update wrapper tick/beatCount for list summaries (state_json only)
    with closing(connect(store.db_path)) as conn:
        with transaction(conn):
            row = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (a.sid,)).fetchone(); st = json.loads(row["state_json"]); st["sim"] = world; st["tick"] = current; st["version"] = version; st["headSeq"] = store.get_session(a.sid)["headSeq"]; st["beatCount"] = a.ticks; st["show"] = {**(st.get("show") or {}), "beatCount": a.ticks}; conn.execute("UPDATE stage_sessions SET state_json=?, world_tick=?, updated_at=? WHERE id=?", (jdumps(st), current, "2026-01-01T00:00:00+00:00", a.sid))
    elapsed = time.perf_counter() - started
    print(json.dumps({"ok": True, "sessionId": a.sid, "ticks": a.ticks, "narrationPerTick": a.narration_per_tick, "events": a.ticks * (max(1, a.narration_per_tick) + 1), "version": version, "elapsedSeconds": round(elapsed, 3), "dbBytes": repo.db_path.stat().st_size if hasattr(repo, "db_path") else 0}, ensure_ascii=False))

if __name__ == "__main__":
    main()
