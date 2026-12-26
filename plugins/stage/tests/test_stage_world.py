"""Phase 2 world-simulation foundation tests: deterministic reducer, validator, scheduler, arbiter, proposals, store commit/recovery."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import tempfile
import time
import unittest

from backend.database.repo import Repo
from backend.stage.arbiter import StaleProposalError, settle_actions
from backend.stage.engine import SimulationEngine, input_digest
from backend.stage.proposals import gather_proposals
from backend.stage.rules import ProposalError, normalize_proposal
from backend.stage.scheduler import WorldTickScheduler
from backend.stage.store import StageStore, StageTickError
from backend.stage.world import (
    CanonicalEventError, apply_batch, apply_event, draw_random, initial_world, rebuild_world, validate_event, world_clock_label, world_digest,
)


def two_rooms(**kw):
    return initial_world(
        seed=kw.pop("seed", 7),
        locations=[
            {"id": "room", "name": "房间", "adjacent": [{"to": "hall", "cost": 3}]},
            {"id": "hall", "name": "走廊", "adjacent": [{"to": "room", "cost": 3}, {"to": "garden", "cost": 5}]},
            {"id": "garden", "name": "花园", "adjacent": [{"to": "hall", "cost": 5}]},
        ],
        cast=kw.pop("cast", [
            {"id": "a", "name": "甲", "location": "room", "initiative": 1},
            {"id": "b", "name": "乙", "location": "room"},
            {"id": "c", "name": "丙", "location": "room", "initiative": 5},
        ]),
        player=kw.pop("player", {"id": "player", "name": "旅人", "location": "room"}),
        **kw,
    )


def prop(pid, actor, tick_id, base_version, **fields):
    return {"proposalId": pid, "kind": fields.pop("kind", "character.action"), "actorId": actor, "baseVersion": base_version, "tickId": tick_id, **fields}


def _ev(etype, payload, **extra):
    return {"type": etype, "payload": payload, **extra}


class WorldContractTests(unittest.TestCase):
    def test_initial_world_is_deterministic_and_clock_is_derived_from_tick_minutes(self):
        w1 = two_rooms(tick_minutes=15, start_label="第1日 22:00")
        w2 = two_rooms(tick_minutes=15, start_label="第1日 22:00")
        self.assertEqual(world_digest(w1), world_digest(w2))
        self.assertEqual(w1["version"], 0)
        self.assertEqual(w1["schemaVersion"], "world.v1")
        self.assertEqual(w1["clock"]["tickMinutes"], 15)
        self.assertEqual(world_clock_label(w1), "第1日 22:00")
        later = copy.deepcopy(w1); later["tick"] = 5
        self.assertEqual(world_clock_label(later), "第1日 23:15")
        later["tick"] = 50
        self.assertEqual(world_clock_label(later), "第2日 10:30")
        # every ordered pair has an initial relationship record
        self.assertIn("a->b", w1["relationships"]); self.assertIn("b->a", w1["relationships"])
        self.assertIn("c->a", w1["relationships"])

    def test_rng_is_deterministic_and_seed_sensitive(self):
        seq1 = [draw_random("0000000000000000")[0] for _ in range(1)]
        a, s1 = draw_random("0000000000000000")
        b, s2 = draw_random("0000000000000000")
        self.assertEqual(a, b); self.assertEqual(s1, s2); self.assertNotEqual(a, 0)
        c, _ = draw_random(s1)
        self.assertNotEqual(a, c)
        x, sx = draw_random("1234567890abcdef"); y, sy = draw_random("1234567890abcdef")
        self.assertEqual((x, sx), (y, sy))

    def test_validator_rejects_bad_schema_version_bounds_and_unknown_actors(self):
        w = two_rooms()
        bad = [
            _ev("unknown.event", {}),
            {"type": "time.advanced", "eventVersion": 99, "payload": {"previousTick": 0, "tick": 1, "delta": 1}},
            _ev("character.moved", {"characterId": "nobody", "from": "room", "to": "hall", "duration": 3}),
            _ev("character.moved", {"characterId": "a", "from": "room", "to": "hall", "duration": 1}),  # cost is 3
            _ev("character.moved", {"characterId": "a", "from": "room", "to": "garden", "duration": 5}),  # not adjacent
            _ev("character.acted", {"characterId": "a", "intent": "fly", "action": "飞"}),
            _ev("character.acted", {"characterId": "a", "intent": "speak", "action": "", "dialogue": ""}),
            _ev("character.acted", {"characterId": "a", "intent": "act", "action": "x", "duration": 0}),
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"affinity": 999}}),
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"popularity": 1}}),
            _ev("relationship.changed", {"from": "a", "to": "a", "dimensions": {"affinity": 1}}),
            _ev("plot.changed", {"plotId": "p1", "title": "新剧情", "status": "resolved"}),
            _ev("world.environment_changed", {"changes": {"weather": "x" * 100}}),
            _ev("world.environment_changed", {"changes": {"planet": "mars"}}),
            _ev("time.advanced", {"previousTick": 1, "tick": 2, "delta": 1}),  # worldtick is 0
        ]
        for ev in bad:
            with self.subTest(ev=ev):
                with self.assertRaises(CanonicalEventError):
                    validate_event(ev, w)

    def test_reducer_is_pure_and_apply_batch_is_versioned(self):
        w = two_rooms()
        before = world_digest(w)
        events = [
            _ev("character.acted", {"characterId": "a", "intent": "act", "action": "鞠躬致谢", "target": "b", "tags": ["help"], "duration": 2}, actorId="a"),
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"trust": 5, "affinity": 2}}),
            _ev("faction.reputation_changed", {"factionId": "guild", "delta": 7}),
            _ev("world.environment_changed", {"changes": {"weather": "rain", "lighting": "dusk"}}),
            _ev("time.advanced", {"previousTick": 0, "tick": 1, "delta": 1}),
        ]
        # inject faction into an initial model
        w2 = initial_world(seed=3, factions=[{"id": "guild", "name": "工匠 guild", "members": ["a"], "reputation": 10}], cast=[{"id": "a", "name": "甲"}, {"id": "b", "name": "乙"}])
        out = apply_batch(w2, events, state_version=1)
        self.assertEqual(out["version"], 1); self.assertEqual(w2["version"], 0); self.assertEqual(world_digest(w2), world_digest(initial_world(seed=3, factions=[{"id": "guild", "name": "工匠 guild", "members": ["a"], "reputation": 10}], cast=[{"id": "a", "name": "甲"}, {"id": "b", "name": "乙"}])))
        self.assertEqual(out["characters"]["a"]["lastAction"], "鞠躬致谢")
        self.assertEqual(out["characters"]["a"]["busyUntilTick"], 2)
        self.assertEqual(out["relationships"]["a->b"]["trust"], 5.0)
        self.assertEqual(out["factions"]["guild"]["reputation"], 17.0)
        self.assertEqual(out["environment"]["weather"], "rain")
        self.assertEqual(out["tick"], 1)
        self.assertEqual(out["metrics"]["beats"], 1)
        one = apply_event(w2, {**events[0], "stateVersion": 1})
        self.assertEqual(one["characters"]["a"]["lastAction"], "鞠躬致谢"); self.assertEqual(w2["characters"]["a"]["lastAction"], "")

    def test_bounds_clamp_and_faction_membership_and_plot_lifecycle(self):
        w = initial_world(seed=1, cast=[{"id": "a", "name": "甲"}, {"id": "b", "name": "乙"}], relationships=[{"from": "a", "to": "b", "affinity": 90}], factions=[{"id": "f1", "name": "派系", "members": ["a"]}], plots=[{"id": "main", "title": "主线", "kind": "main", "status": "open"}])
        w = apply_batch(w, [
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"affinity": 25}}),
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"affinity": 25}}),
            _ev("faction.reputation_changed", {"factionId": "f1", "delta": 20}),
            _ev("faction.membership_changed", {"factionId": "f1", "characterId": "b", "action": "join"}),
            _ev("plot.changed", {"plotId": "main", "title": "主线", "kind": "main", "status": "active", "progressDelta": 30}),
            _ev("time.advanced", {"previousTick": 0, "tick": 1, "delta": 1}),
        ], state_version=1)
        self.assertEqual(w["relationships"]["a->b"]["affinity"], 100.0)
        self.assertEqual(w["factions"]["f1"]["reputation"], 20.0)
        self.assertEqual(w["factions"]["f1"]["members"], ["a", "b"]); self.assertEqual(w["characters"]["b"]["factions"], ["f1"])
        self.assertEqual(w["plots"]["main"]["status"], "active"); self.assertEqual(w["plots"]["main"]["progress"], 30.0)
        w = apply_batch(w, [
            _ev("faction.membership_changed", {"factionId": "f1", "characterId": "a", "action": "leave"}),
            _ev("plot.changed", {"plotId": "main", "title": "主线", "kind": "main", "status": "resolved", "progressDelta": 40}),
            _ev("plot.changed", {"plotId": "main", "title": "主线", "kind": "main", "status": "resolved", "progressDelta": 40}),
        ], state_version=2)
        self.assertEqual(w["factions"]["f1"]["members"], ["b"]); self.assertEqual(w["characters"]["a"]["factions"], [])
        self.assertEqual(w["plots"]["main"]["status"], "resolved"); self.assertEqual(w["plots"]["main"]["progress"], 100.0)
        with self.assertRaises(CanonicalEventError):
            apply_batch(w, [_ev("plot.changed", {"plotId": "main", "title": "主线", "kind": "main", "status": "active", "progressDelta": 1})], state_version=3)
        with self.assertRaises(CanonicalEventError):
            validate_event(_ev("plot.changed", {"plotId": "new", "title": "新", "status": "failed"}), w)

    def test_snapshot_plus_event_replay_equals_live_state(self):
        start = two_rooms()
        ticks = []
        w = start
        for i in range(1, 4):
            proposals = [prop(f"p{i}-a", "a", f"t{i}", w["version"], intent="move" if i == 1 else "speak", target="hall" if i == 1 else "b", dialogue="你好" if i != 1 else "", duration=2)]
            st = SimulationEngine.settle_tick(w, proposals, f"t{i}")
            events = [{**e, "stateVersion": i, "seq": idx + 1} for idx, e in enumerate(st.events)]
            w = apply_batch(w, events, state_version=i)
            ticks.append(events)
        snap0 = start
        all_events = [e for batch in ticks for e in batch]
        rebuilt = rebuild_world(snap0, all_events)
        self.assertEqual(world_digest(rebuilt), world_digest(w))
        # from an intermediate snapshot only later events are needed
        mid = apply_batch(snap0, [{**e, "seq": idx+1} for idx, e in enumerate(ticks[0])], state_version=1)
        later = [e for batch in ticks[1:] for e in batch]
        self.assertEqual(world_digest(rebuild_world(mid, later)), world_digest(w))
        with self.assertRaises(CanonicalEventError):
            rebuild_world(snap0, [e for e in all_events if e["stateVersion"] != 1])  # version gap


class SchedulerAndArbiterTests(unittest.TestCase):
    def test_durations_let_characters_act_on_their_own_tick_and_travel_cost_is_rule_enforced(self):
        w = two_rooms()
        self.assertEqual(WorldTickScheduler.eligible_actors(w), ["a", "b", "c"])
        # A moves to hall (cost 3); B speaks (duration 2); C observes (default 1)
        props = [
            prop("p-a", "a", "t1", 0, intent="move", target="hall", duration=1, priority=100),
            prop("p-b", "b", "t1", 0, intent="speak", dialogue="我先想想", duration=2, priority=90),
            prop("p-c", "c", "t1", 0, intent="observe", action="静静看着", priority=10),
        ]
        r = SimulationEngine.settle_tick(w, props, "t1")
        moved = next(e for e in r.events if e["type"] == "character.moved")
        self.assertEqual(moved["payload"]["duration"], 3)  # model asked 1, rule engine forced graph cost 3
        self.assertEqual(r.world["tick"], 1)
        self.assertEqual(r.world["characters"]["a"]["location"], "hall")
        self.assertEqual(r.world["characters"]["a"]["busyUntilTick"], 3)
        self.assertEqual(r.world["characters"]["b"]["busyUntilTick"], 2)
        self.assertEqual(r.world["characters"]["c"]["busyUntilTick"], 1)
        # at tick1 only C is free; A is still travelling until tick3, B resting until tick2
        self.assertEqual(WorldTickScheduler.eligible_actors(r.world), ["c"])
        self.assertEqual(WorldTickScheduler.next_tick(r.world), 2)
        # the next cycle runs at world tick 1: C acts with duration 2, so C is busy until tick 3
        r2 = SimulationEngine.settle_tick(r.world, [prop("p2-c", "c", "t2", 1, intent="speak", dialogue="他们走了", duration=2, priority=80)], "t2")
        self.assertEqual(r2.world["tick"], 2)
        self.assertEqual(r2.world["characters"]["c"]["busyUntilTick"], 3)
        self.assertEqual(WorldTickScheduler.next_tick(r2.world), 3)
        self.assertEqual(WorldTickScheduler.eligible_actors(r2.world), ["b"])  # only B has recovered by tick 2
        # at tick 3 A (travel done) and C (speech done) are available again, B waited and is also eligible
        self.assertEqual(WorldTickScheduler.eligible_actors({**r2.world, "tick": 3}), ["a", "b", "c"])

    def test_tie_order_is_seeded_and_input_order_independent(self):
        base = two_rooms(cast=[{"id": "a", "name": "甲", "location": "room"}, {"id": "c", "name": "丙", "location": "room"}])
        def proposals():
            return [
                prop("p-a", "a", "t1", 0, intent="move", target="hall", priority=50),
                prop("p-c", "c", "t1", 0, intent="act", target="a", action="拦住甲", tags=["block_move"], priority=50),
            ]
        outcomes = set()
        for seed in range(1, 25):
            w = copy.deepcopy(base); w["seed"] = seed; w["rngState"] = initial_world(seed=seed)["rngState"]
            r1 = SimulationEngine.settle_tick(w, proposals(), "t1")
            r2 = SimulationEngine.settle_tick(w, list(reversed(proposals())), "t1")
            strip = lambda r: [(e["type"], e["payload"]) for e in r.events]
            self.assertEqual(strip(r1), strip(r2), "input list order must not bias arbitration")
            self.assertEqual(r1.rng_state, r2.rng_state)
            outcomes.add("moved" if any(e["type"] == "character.moved" for e in r1.events) else "blocked")
        self.assertEqual(outcomes, {"moved", "blocked"}, "seed must decide equal-rank conflicts")

    def test_conflict_graph_uses_consistent_snapshot_and_blocks_move(self):
        w = two_rooms()
        props = [
            prop("p-a", "a", "t1", 0, intent="move", target="hall"),
            prop("p-b", "b", "t1", 0, intent="speak", target="a", dialogue="等等，别走！", tags=["comfort"], priority=10),
            prop("p-c", "c", "t1", 0, intent="act", target="a", action="挡在门前", tags=["block_move"]),
        ]
        r = SimulationEngine.settle_tick(w, props, "t1")
        types = [(e["type"], e.get("actorId") or e["payload"].get("from")) for e in r.events]
        self.assertIn(("character.acted", "c"), types)
        failed_a = next(e for e in r.events if e["type"] == "character.action_failed" and e["payload"]["characterId"] == "a")
        self.assertEqual(failed_a["payload"]["reasonCode"], "blocked_by:c")
        self.assertFalse(any(e["type"] == "character.moved" for e in r.events))
        self.assertEqual(r.world["characters"]["a"]["location"], "room")
        # B's planning snapshot and settlement both see A still present after the block
        self.assertTrue(any(e["type"] == "character.acted" and e["actorId"] == "b" and e["payload"]["dialogue"] == "等等，别走！" for e in r.events))
        self.assertEqual(r.world["relationships"]["b->a"]["affinity"], 1.0)
        self.assertEqual(r.world["relationships"]["b->a"]["trust"], 1.0)
        self.assertEqual(r.world["relationships"]["c->a"]["tension"], 1.0)
        # reasoning inputs were not mutated by settlement
        self.assertEqual(w["characters"]["a"]["location"], "room"); self.assertEqual(w["relationships"]["b->a"]["affinity"], 0.0)

    def test_higher_priority_mover_leaves_before_later_interactions_and_dependents_fail_cleanly(self):
        w = two_rooms()
        props = [
            prop("p-a", "a", "t1", 0, intent="move", target="hall", priority=100),
            prop("p-b", "b", "t1", 0, intent="speak", target="a", dialogue="等等", priority=50),
            prop("p-c", "c", "t1", 0, intent="act", target="a", action="拦住", tags=["block_move"], priority=50),
        ]
        r = SimulationEngine.settle_tick(w, props, "t1")
        moved = next(e for e in r.events if e["type"] == "character.moved")
        self.assertEqual(moved["payload"]["to"], "hall")
        failed = [e for e in r.events if e["type"] == "character.action_failed"]
        self.assertEqual({e["payload"]["characterId"] for e in failed}, {"b", "c"})
        self.assertTrue(all(e["payload"]["reasonCode"] == "target_absent" for e in failed))
        self.assertEqual(r.world["characters"]["b"]["lastAction"].startswith("未能完成"), True)
        self.assertEqual(r.world["relationships"]["b->a"]["affinity"], 0.0)

    def test_invalid_proposals_are_diagnostics_and_stale_version_aborts_whole_tick(self):
        w = two_rooms()
        good = prop("p-b", "b", "t1", 0, intent="speak", dialogue="早上好", priority=1)
        bad = [prop("p-x", "a", "t1", 0, intent="fly", action="飞"), prop("p-y", "ghost", "t1", 0, intent="speak", dialogue="?")]
        r = SimulationEngine.settle_tick(w, [good] + bad, "t1")
        self.assertEqual(r.accepted, ["p-b"])
        self.assertEqual({x["proposalId"] for x in r.rejected}, {"p-x", "p-y"})
        self.assertEqual(r.world["version"], 1)
        stale = prop("p-old", "a", "t1", 0, intent="speak", dialogue="旧状态", priority=99)
        w1 = r.world
        with self.assertRaises(StaleProposalError) as ctx:
            SimulationEngine.settle_tick(w1, [stale], "t2")
        self.assertEqual(ctx.exception.code, "stale_world")
        # duplicate actor: deterministic winner only
        props = [prop("p-z", "b", "t1", 0, intent="speak", dialogue="A", priority=10), prop("p-a2", "b", "t1", 0, intent="speak", dialogue="B", priority=50)]
        rr = SimulationEngine.settle_tick(w, props, "t1")
        acted = [e for e in rr.events if e["type"] == "character.acted" and e["actorId"] == "b"]
        self.assertEqual(len(acted), 1); self.assertEqual(acted[0]["payload"]["dialogue"], "B")
        self.assertTrue(any(x["code"] == "duplicate_actor" for x in rr.rejected))

    def test_director_intervention_is_audited_bounded_and_cannot_directly_write_state(self):
        w = initial_world(seed=5, cast=[{"id": "a", "name": "甲"}], plots=[{"id": "p-main", "title": "主线", "kind": "main", "status": "open"}])
        env_prop = {"proposalId": "d1", "kind": "director.intervention", "actorId": "director", "baseVersion": 0, "tickId": "t1", "interventionKind": "environment", "summary": "天色渐暗", "changes": {"weather": "rain", "lighting": "dusk"}}
        plot_prop = {"proposalId": "d2", "kind": "director.intervention", "actorId": "director", "baseVersion": 0, "tickId": "t1", "interventionKind": "plot", "summary": "推进主线", "plot": {"plotId": "p-main", "title": "主线", "kind": "main", "status": "active", "progressDelta": 10}}
        bad_prop = {"proposalId": "d3", "kind": "director.intervention", "actorId": "director", "baseVersion": 0, "tickId": "t1", "interventionKind": "environment", "changes": {"weather": "x" * 100}}
        r = SimulationEngine.settle_tick(w, [env_prop, plot_prop, bad_prop], "t1")
        self.assertEqual(r.accepted, ["d1", "d2"])
        self.assertEqual(r.rejected[-1]["proposalId"], "d3")
        self.assertEqual(r.world["environment"]["weather"], "rain")
        self.assertEqual(r.world["plots"]["p-main"]["status"], "active"); self.assertEqual(r.world["plots"]["p-main"]["progress"], 10.0)
        self.assertEqual(r.world["metrics"]["directorInterventions"], 2)
        self.assertEqual(w["metrics"]["directorInterventions"], 0)
        with self.assertRaises(ProposalError):
            normalize_proposal({**env_prop, "changes": {"weather": 123}}, w)

    def test_player_action_is_transcript_plus_domain_events_only(self):
        w = two_rooms()
        props = [prop("p-player", "player", "t1", 0, kind="player.action", intent="move", target="hall", action="推门出去", priority=100)]
        r = SimulationEngine.settle_tick(w, props, "t1")
        transcript = next(e for e in r.events if e["type"] == "player.action")
        self.assertEqual(transcript["payload"]["content"], "推门出去")
        self.assertEqual(r.world["characters"]["player"]["location"], "hall")
        self.assertEqual(r.world["characters"]["player"]["busyUntilTick"], 3)
        # player never acts autonomously in the scheduler
        self.assertNotIn("player", WorldTickScheduler.eligible_actors(r.world))

    def test_schedule_environment_and_plot_fire_deterministically_at_due_tick(self):
        w = two_rooms(schedules=[{"id": "s-weather", "dueTick": 3, "kind": "environment", "payload": {"weather": "storm", "lighting": "night"}}, {"id": "s-plot", "dueTick": 3, "kind": "plot", "payload": {"plotId": "random-1", "title": "夜雨来客", "kind": "random", "status": "active", "note": "由日程触发"}}], cast=[{"id": "a", "name": "甲", "location": "room"}])
        props = [prop("p-a", "a", "t1", 0, intent="observe", action="等待", duration=5)]
        r = SimulationEngine.settle_tick(w, props, "t1")
        self.assertEqual(r.world["tick"], 3)
        self.assertEqual(r.world["schedules"][0]["status"], "pending")
        # next cycle at tick 3 fires both due schedules before any actor action
        r2 = SimulationEngine.settle_tick(r.world, [], "t2")
        fired = [e["payload"]["scheduleId"] for e in r2.events if e["type"] == "schedule.fired"]
        self.assertEqual(fired, ["s-plot", "s-weather"])
        self.assertEqual(r2.world["environment"]["weather"], "storm"); self.assertEqual(r2.world["environment"]["lighting"], "night")
        self.assertEqual(r2.world["plots"]["random-1"]["title"], "夜雨来客"); self.assertEqual(r2.world["plots"]["random-1"]["status"], "active")
        self.assertEqual(r2.world["tick"], 5)
        self.assertTrue(all(s["status"] == "fired" for s in r2.world["schedules"]))
        # replay pure settlement again produces identical result
        r2b = SimulationEngine.settle_tick(r.world, [], "t2")
        self.assertEqual([(e["type"], e["payload"]) for e in r2.events], [(e["type"], e["payload"]) for e in r2b.events])


class ProposalManagerTests(unittest.TestCase):
    def test_concurrent_collection_enforces_semaphore_stamps_envelope_and_sorts_results(self):
        w = two_rooms(cast=[{"id": str(i), "name": f"角色{i}"} for i in range(1, 5)])
        active = 0; peak = 0
        async def call(i):
            nonlocal active, peak
            active += 1; peak = max(peak, active)
            await asyncio.sleep(0.05)
            active -= 1
            return {"intent": "speak", "dialogue": f"hello{i}", "proposalId": "forged", "baseVersion": 999, "actorId": "forged"}
        reqs = [{"actorId": str(i), "call": (lambda i=i: call(i))} for i in range(1, 5)]
        async def main():
            started = time.perf_counter()
            out = await gather_proposals(w, "t1", reqs, timeout=1.0, max_concurrent=2)
            return out, time.perf_counter() - started
        out, elapsed = asyncio.run(main())
        self.assertLessEqual(peak, 2); self.assertGreaterEqual(elapsed, 0.095)
        self.assertEqual([p["actorId"] for p in out["accepted"]], ["1", "2", "3", "4"])
        self.assertTrue(all(p["baseVersion"] == 0 and p["tickId"] == "t1" and p["tick"] == 0 for p in out["accepted"]))
        self.assertTrue(all(p["proposalId"].startswith("prop-t1-") for p in out["accepted"]))
        self.assertEqual(out["rejected"], [])

    def test_timeout_model_error_invalid_output_and_stale_fencing(self):
        w = two_rooms()
        async def slow(): await asyncio.sleep(0.2); return {"intent": "speak", "dialogue": "too late"}
        async def boom(): raise RuntimeError("upstream exploded")
        async def invalid(): return {"intent": "dance", "action": "跳舞"}
        async def good():
            await asyncio.sleep(0.05)
            return {"intent": "speak", "dialogue": "ok"}
        version = {"v": 0}
        async def stale(): await asyncio.sleep(0.02); version["v"] = 1; return {"intent": "speak", "dialogue": "old world"}
        reqs = [
            {"actorId": "a", "call": slow}, {"actorId": "b", "call": boom}, {"actorId": "c", "call": invalid},
        ]
        records = []
        out = asyncio.run(gather_proposals(w, "t1", reqs, timeout=0.05, max_concurrent=4, on_record=records.append))
        self.assertEqual(out["accepted"], [])
        by_id = {p["proposalId"]: p for p in out["rejected"]}
        self.assertEqual(by_id["prop-t1-a"]["status"], "expired"); self.assertEqual(by_id["prop-t1-b"]["code"], "model_error"); self.assertEqual(by_id["prop-t1-c"]["code"], "schema")
        out2 = asyncio.run(gather_proposals(w, "t1", [{"actorId": "a", "call": good}, {"actorId": "b", "call": stale}], timeout=1, version_provider=lambda: version["v"]))
        self.assertEqual([p["actorId"] for p in out2["accepted"]], [])  # version already changed after stale call; even good returns after stale mutated version -> both stale
        self.assertTrue(all(r["code"] == "stale_world" and r["status"] == "stale" for r in out2["rejected"]))

    def test_outer_cancellation_cancels_inflight_producers_and_emits_cancelled_records(self):
        w = two_rooms()
        started = asyncio.Event(); release = asyncio.Event()
        async def hang():
            started.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                raise
            return {"intent": "speak", "dialogue": "never"}
        records = []
        async def main():
            task = asyncio.create_task(gather_proposals(w, "t1", [{"actorId": "a", "call": hang}, {"actorId": "b", "call": hang}], timeout=10, on_record=records.append))
            await started.wait(); await asyncio.sleep(0.02)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        asyncio.run(main())
        self.assertEqual(len(records), 2)
        self.assertTrue(all(r["status"] == "cancelled" and r["code"] == "cancelled" for r in records))
        self.assertEqual(records and sorted(r["actorId"] for r in records), ["a", "b"])


class StoreIntegrationTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.repo = Repo(self._td.name); self.repo.init()
        self.store = StageStore(self.repo.db_path); self.store.init()
        self.sid = "stage-worldtest"
        self.initial = two_rooms(schedules=[{"id": "s-env", "dueTick": 3, "kind": "environment", "payload": {"weather": "rain"}}])
        self.store.create_world_session(self.sid, "世界测试", self.initial, config={"runtime": {}}, status="waiting_player")

    def tearDown(self):
        self._td.cleanup()

    def _events(self):
        return self.store.get_events(self.sid, 0, 1000)["events"]

    def test_single_transaction_commit_projection_idempotency_and_version_fence(self):
        w = self.store.get_world(self.sid)
        props = [
            prop("p-a", "a", "t1", 0, intent="move", target="hall", priority=100),
            prop("p-b", "b", "t1", 0, intent="act", target="c", action="安慰丙", tags=["comfort"], priority=20),
        ]
        res = SimulationEngine.commit(self.store, self.sid, w, props, "t1")
        self.assertFalse(res["idempotent"]); self.assertEqual(res["stateVersion"], 1)
        evs = self._events(); self.assertEqual([e["seq"] for e in evs], list(range(1, len(evs) + 1)))
        self.assertTrue(all(e["stateVersion"] == 1 for e in evs))
        self.assertEqual([e["type"] for e in evs], ["character.moved", "character.acted", "relationship.changed", "time.advanced"])
        live = self.store.get_world(self.sid)
        self.assertEqual(live["version"], 1); self.assertEqual(live["tick"], 1)
        self.assertEqual(live["characters"]["a"]["location"], "hall")
        self.assertEqual(live["relationships"]["b->c"]["trust"], 1.0)
        # relational projections equal reducer state
        with self.repo.db() as conn:
            ch = {r["character_id"]: dict(r) for r in conn.execute("SELECT * FROM stage_character_states WHERE session_id=?", (self.sid,)).fetchall()}
            rel = conn.execute("SELECT * FROM stage_relationships WHERE session_id=? AND from_id='b' AND to_id='c'", (self.sid,)).fetchone()
            self.assertEqual(ch["a"]["location"], "hall"); self.assertEqual(ch["b"]["last_action"], "安慰丙")
            self.assertAlmostEqual(rel["trust"], 1.0); self.assertIn("respect", rel["flags_json"])
        # snapshots exist for v0 and v1; rebuilding full projection from v0 + log equals live snapshot
        snap0 = self.store.get_world_snapshot_at(self.sid, 0)
        rebuilt = rebuild_world(snap0["world"], self._events())
        self.assertEqual(world_digest(rebuilt), world_digest(live))
        # commit retry with same tick and same inputs is idempotent: no new events, same world
        again = SimulationEngine.commit(self.store, self.sid, w, props, "t1")
        self.assertTrue(again["idempotent"]); self.assertEqual(len(again["events"]), len(evs)); self.assertEqual(world_digest(self.store.get_world(self.sid)), world_digest(live))
        # reusing tickId with different input is rejected
        with self.assertRaises(StageTickError) as ctx:
            SimulationEngine.commit(self.store, self.sid, w, [prop("p-a", "a", "t1", 0, intent="observe", action="改变输入")], "t1")
        self.assertEqual(ctx.exception.code, "tick_idempotency_conflict")
        # stale base version aborts the new tick, no canonical events appended
        with self.assertRaises(StageTickError) as ctx2:
            SimulationEngine.commit(self.store, self.sid, w, [], "t-stale")
        self.assertEqual(ctx2.exception.code, "stale_world")
        self.assertEqual(len(self._events()), len(evs)); self.assertEqual(self.store.get_world(self.sid)["version"], 1)
        # begin_tick refused to even create a tick row for the stale version; existing committed tick remains intact
        self.assertEqual([t["tickId"] for t in self.store.list_ticks(self.sid)], ["t1"])
        self.assertEqual(self.store.list_ticks(self.sid)[0]["status"], "committed")
        # direct store-level stale commit also marks an already-open tick aborted rather than applying it
        self.store.begin_tick(self.sid, "t-direct-stale", base_version=1)
        with self.assertRaises(StageTickError) as ctx3:
            self.store.commit_world_tick(self.sid, "t-direct-stale", 0, [])
        self.assertEqual(ctx3.exception.code, "stale_world")
        self.assertEqual(next(t for t in self.store.list_ticks(self.sid) if t["tickId"] == "t-direct-stale")["status"], "aborted")

    def test_second_tick_due_schedule_and_partial_seq_projection(self):
        w = self.store.get_world(self.sid)
        # All three actors choose a 5-tick observation; the pending environment schedule due at tick 3 is the next event time.
        wait_props = [prop(f"p-{a}", a, "t1b", 0, intent="observe", action="等待", duration=5) for a in ("a", "b", "c")]
        r1 = SimulationEngine.commit(self.store, self.sid, w, wait_props, "t1b")
        self.assertEqual(r1["world"]["tick"], 3)
        # mid-batch projection at the first event of tick 2: version must remain committed version until batch complete
        w1 = self.store.get_world(self.sid)
        self.assertEqual(w1["version"], 1)
        # also verify committed tick ordering without the stale t1 attempt interfering
        self.assertEqual(r1["world"]["tick"], 3)
        r2 = SimulationEngine.commit(self.store, self.sid, w1, [], "t2")
        seqs = [e["seq"] for e in r2["events"]]
        self.assertEqual([e["type"] for e in r2["events"]], ["schedule.fired", "world.environment_changed", "time.advanced"])
        partial = self.store.get_world(self.sid, seqs[1])
        self.assertEqual(partial["version"], 1, "partial batch projection must not claim committed target version")
        self.assertTrue(any(e["type"] == "schedule.fired" for e in r2["events"]))
        final = self.store.get_world(self.sid)
        self.assertEqual(final["version"], 2); self.assertEqual(final["tick"], 5)
        self.assertEqual(final["environment"]["weather"], "rain"); self.assertEqual(final["schedules"][0]["status"], "fired")
        self.assertEqual(self.store.list_ticks(self.sid, 10)[0]["tickId"], "t2")

    def test_crash_recovery_discards_open_tick_and_proposals_then_allows_clean_retry(self):
        w = self.store.get_world(self.sid)
        tick = self.store.begin_tick(self.sid, "t-crash", base_version=0)
        self.assertEqual(tick["status"], "open")
        with self.assertRaises(StageTickError) as ctx:
            self.store.begin_tick(self.sid, "t-other", base_version=0)
        self.assertEqual(ctx.exception.code, "tick_in_progress")
        self.store.record_proposal(self.sid, "t-crash", {"proposalId": "p-a", "actorId": "a", "baseVersion": 0, "status": "accepted", "proposal": {"kind": "character.action", "intent": "speak", "dialogue": "未提交草稿"}})
        self.assertEqual(self.store.list_proposals(self.sid, "t-crash")[0]["status"], "accepted")
        recovered = self.store.recover_incomplete_ticks(self.sid)
        self.assertEqual([(r["tickId"], r["status"]) for r in recovered], [("t-crash", "aborted")])
        self.assertEqual(self.store.list_proposals(self.sid, "t-crash")[0]["status"], "cancelled")
        self.assertEqual(world_digest(self.store.get_world(self.sid)), world_digest(self.initial))
        self.assertEqual(self._events(), [])
        # old tick can never commit after recovery
        with self.assertRaises(StageTickError) as ctx2:
            self.store.commit_world_tick(self.sid, "t-crash", 0, [])
        self.assertEqual(ctx2.exception.code, "tick_aborted")
        # retry with fresh tick id on same world version works normally
        r = SimulationEngine.commit(self.store, self.sid, self.store.get_world(self.sid), [prop("p-a", "a", "t-retry", 0, intent="speak", dialogue="重试成功", priority=99)], "t-retry")
        self.assertEqual(r["stateVersion"], 1); self.assertEqual(self.store.get_world(self.sid)["characters"]["a"]["lastAction"], "重试成功")
        self.assertTrue(self.store.recover_incomplete_ticks(self.sid) == [])

    def test_invalid_canonical_event_rolls_back_atomically_and_cannot_pollute_world(self):
        w = self.store.get_world(self.sid)
        self.store.begin_tick(self.sid, "t-bad", base_version=0)
        bad_events = [
            _ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"affinity": 20}, "reason": "valid first event"}, actorId="a"),
            _ev("relationship.changed", {"from": "a", "to": "ghost", "dimensions": {"affinity": 1}}),
        ]
        with self.assertRaises(CanonicalEventError):
            self.store.commit_world_tick(self.sid, "t-bad", 0, bad_events)
        self.assertEqual(self._events(), [])
        self.assertEqual(world_digest(self.store.get_world(self.sid)), world_digest(w))
        self.assertEqual(self.store.get_world(self.sid)["relationships"]["a->b"]["affinity"], 0.0)
        # tick stayed open on validation failure; explicit abort closes it, then a clean new tick commits
        self.assertEqual(self.store.list_ticks(self.sid)[0]["status"], "open")
        self.store.abort_tick(self.sid, "t-bad", "invalid event")
        r = SimulationEngine.commit(self.store, self.sid, self.store.get_world(self.sid), [], "t-clean")
        self.assertEqual(r["world"]["version"], 1); self.assertEqual(r["world"]["relationships"]["a->b"]["affinity"], 0.0)

    def test_stage_service_startup_cleans_open_ticks(self):
        from backend.stage.service import StageService
        w = self.store.get_world(self.sid)
        self.store.begin_tick(self.sid, "t-open", base_version=0)
        svc = StageService(self.repo)
        try:
            svc.recover_on_startup()
            ticks = self.store.list_ticks(self.sid)
            self.assertEqual(ticks[0]["tickId"], "t-open"); self.assertEqual(ticks[0]["status"], "aborted")
            self.assertIn("server_restart", ticks[0]["error"])
        finally:
            svc.shutdown()


if __name__ == "__main__":
    unittest.main()
