"""Real SQLite tests for durable card-stage budgets; every test uses temporary databases and synthetic identifiers."""
from __future__ import annotations

import sqlite3
import tempfile
import threading
import unittest
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from backend import card_stage_budget as budget

DAY = "2026-12-29"
DAY_SCOPE = "day:2026-12-29"
OWNER = "character-a"


class DurableBudgetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db_path = Path(self.tmp.name) / "card-stage-budget.sqlite3"
        self.LIMITS = budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=50)
        self.conn = self._open()
        budget.ensure_schema(self.conn)

    @staticmethod
    def _close(conn):
        try:
            conn.close()
        except sqlite3.Error:
            pass

    def _open(self):
        conn = sqlite3.connect(str(self.db_path), timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        self.addCleanup(self._close, conn)
        return conn

    def _reserve(
        self, *, conn=None, owner=OWNER, limits=None, day=DAY, input_chars=4,
        max_output_tokens=10, clock=None,
    ):
        return budget.reserve(
            self.conn if conn is None else conn,
            owner,
            self.LIMITS if limits is None else limits,
            day=day,
            input_chars=input_chars,
            max_output_tokens=max_output_tokens,
            clock=clock,
        )

    def _settle(self, reservation_id, *, conn=None, actual_output_tokens=0, clock=None):
        return budget.settle(
            self.conn if conn is None else conn,
            reservation_id,
            actual_output_tokens=actual_output_tokens,
            clock=clock,
        )

    def _usage_row(self, *, conn=None, owner=OWNER, scope=DAY_SCOPE):
        row = (self.conn if conn is None else conn).execute(
            "SELECT calls, input_chars, output_tokens, reserved_tokens FROM card_stage_usage"
            " WHERE character_id = ? AND scope = ?",
            (owner, scope),
        ).fetchone()
        return None if row is None else tuple(row)

    def _reservation_row(self, reservation_id, *, conn=None):
        row = (self.conn if conn is None else conn).execute(
            "SELECT id, character_id, scope, reserved_tokens, created_at, finalized_at,"
            " actual_output_tokens FROM card_stage_budget_reservations WHERE id = ?",
            (reservation_id,),
        ).fetchone()
        return None if row is None else tuple(row)

    def _count(self, table, *, conn=None):
        return (self.conn if conn is None else conn).execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]

    def _assert_exceeded(self, code, fn, /, *args, **kwargs):
        with self.assertRaises(budget.BudgetExceeded) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(caught.exception.reason, code)
        self.assertTrue(caught.exception.message)
        return caught.exception

    def _race(self, workers, action, *, expected_errors=(budget.BudgetExceeded,)):
        barrier = threading.Barrier(workers)
        lock = threading.Lock()
        successes, denials, failures = [], [], []

        def worker(index):
            conn = None
            try:
                conn = sqlite3.connect(str(self.db_path), timeout=30.0, isolation_level=None)
                barrier.wait(timeout=15.0)
                try:
                    result = action(conn, index)
                except expected_errors as exc:
                    label = exc.code if isinstance(exc, budget.BudgetExceeded) else type(exc).__name__
                    with lock:
                        denials.append(label)
                else:
                    with lock:
                        successes.append(result)
            except BaseException as exc:
                with lock:
                    failures.append(f"{type(exc).__name__}: {exc}")
            finally:
                if conn is not None:
                    self._close(conn)

        threads = [threading.Thread(target=worker, args=(index,), daemon=True) for index in range(workers)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=35.0)
        return successes, denials, failures, [thread.name for thread in threads if thread.is_alive()]

    def test_01_schema_is_additive_idempotent_and_uses_wal_with_busy_timeout(self):
        self.conn.execute("CREATE TABLE unrelated(id INTEGER PRIMARY KEY, value TEXT)")
        self.conn.execute("INSERT INTO unrelated(value) VALUES('keep-me')")
        budget.ensure_schema(self.conn)
        budget.ensure_schema(self.conn)
        other = self._open()
        budget.ensure_schema(other)

        tables = {row[0] for row in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"card_stage_usage", "card_stage_budget_reservations", "unrelated"} <= tables)
        self.assertEqual([tuple(row) for row in self.conn.execute("SELECT value FROM unrelated")], [("keep-me",)])
        self.assertEqual(str(self.conn.execute("PRAGMA journal_mode").fetchone()[0]).lower(), "wal")
        self.assertGreaterEqual(int(self.conn.execute("PRAGMA busy_timeout").fetchone()[0]), budget.BUSY_TIMEOUT_MS)
        self.assertEqual(self._count("card_stage_usage"), 0)
        self.assertEqual(self._count("card_stage_budget_reservations"), 0)
        self.assertEqual(
            budget.get_usage(other, OWNER, day=DAY),
            budget.Usage(character_id=OWNER, scope=DAY_SCOPE),
        )
        self.assertEqual(self._count("card_stage_usage"), 0)

    def test_02_reservations_persist_across_new_connections_and_restart_like_reopen(self):
        limits = budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=50)
        first = self._reserve(limits=limits, input_chars=7, max_output_tokens=11)
        second = self._reserve(limits=limits, input_chars=3, max_output_tokens=9)
        self.assertNotEqual(first.id, second.id)
        for receipt in (first, second):
            self.assertEqual(len(receipt.id), 32)
            self.assertEqual(uuid.UUID(receipt.id).version, 4)
            self.assertEqual(receipt.character_id, OWNER)
            self.assertEqual(receipt.scope, DAY_SCOPE)

        self.conn.close()
        reopened = self._open()
        persisted = budget.get_usage(reopened, OWNER, day=DAY)
        self.assertEqual(persisted, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=10, reserved_tokens=20))
        updated = budget.settle(reopened, first.id, actual_output_tokens=6)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=10, output_tokens=6, reserved_tokens=9))
        reopened.close()

        again = self._open()
        self.assertEqual(
            budget.get_usage(again, OWNER, day=DAY),
            budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=10, output_tokens=6, reserved_tokens=9),
        )
        first_row = self._reservation_row(first.id, conn=again)
        second_row = self._reservation_row(second.id, conn=again)
        self.assertIsNotNone(first_row[5])
        self.assertEqual(first_row[6], 6)
        self.assertIsNone(second_row[5])
        self.assertIsNone(second_row[6])

    def test_03_settle_releases_only_its_reservation_and_commits_actual_output(self):
        limits = budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=60)
        first = self._reserve(limits=limits, input_chars=5, max_output_tokens=20)
        second = self._reserve(limits=limits, input_chars=6, max_output_tokens=15)
        self.assertEqual(self._usage_row(), (2, 11, 0, 35))

        updated = self._settle(first.id, actual_output_tokens=6)
        expected = budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=11, output_tokens=6, reserved_tokens=15)
        self.assertEqual(updated, expected)
        self.assertEqual(budget.get_usage(self.conn, OWNER, day=DAY), expected)
        self.assertEqual(self._usage_row(), (2, 11, 6, 15))

        updated = self._settle(second.id, actual_output_tokens=0)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=11, output_tokens=6))
        self.assertEqual(self._usage_row(), (2, 11, 6, 0))

    def test_04_error_path_is_explicitly_finalized_with_its_full_reservation(self):
        receipt = self._reserve(input_chars=8, max_output_tokens=12)

        def invoke():
            raise RuntimeError("synthetic provider failure")

        try:
            invoke()
        except RuntimeError:
            self.assertEqual(self._usage_row(), (1, 8, 0, 12))
            self.assertEqual(budget.get_usage(self.conn, OWNER, day=DAY).reserved_tokens, 12)
            updated = self._settle(receipt.id, actual_output_tokens=receipt.reserved_tokens)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=1, input_chars=8, output_tokens=12))
        self.assertEqual(self._usage_row(), (1, 8, 12, 0))
        self.assertIsNotNone(self._reservation_row(receipt.id)[5])
        self.assertEqual(self._reservation_row(receipt.id)[6], 12)

    def test_05_crash_like_abandonment_stays_reserved_fail_closed_after_reopen(self):
        limits = budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=15)
        abandoned = self._reserve(limits=limits, input_chars=5, max_output_tokens=15)
        self.conn.close()
        reopened = self._open()
        later = lambda: datetime(2027, 1, 3, 12, 0, tzinfo=timezone.utc)

        self.assertEqual(self._usage_row(conn=reopened), (1, 5, 0, 15))
        self.assertIsNone(self._reservation_row(abandoned.id, conn=reopened)[5])
        self._assert_exceeded(
            "output_budget_exhausted", budget.reserve, reopened, OWNER, limits,
            day=DAY, input_chars=0, max_output_tokens=1, clock=later,
        )
        self.assertEqual(self._usage_row(conn=reopened), (1, 5, 0, 15))
        fresh = budget.reserve(reopened, OWNER, limits, day="2027-01-03", input_chars=0, max_output_tokens=1, clock=later)
        self.assertEqual(fresh.scope, "day:2027-01-03")
        self.assertEqual(self._usage_row(conn=reopened, scope="day:2027-01-03"), (1, 0, 0, 1))
        self.assertEqual(self._usage_row(conn=reopened), (1, 5, 0, 15))

    def test_06_settlement_is_strictly_once_and_unknown_reservations_change_nothing(self):
        receipt = self._reserve(max_output_tokens=10)
        updated = self._settle(receipt.id, actual_output_tokens=4)
        self.assertEqual(updated.output_tokens, 4)
        usage_before = self._usage_row()
        reservation_before = self._reservation_row(receipt.id)

        for actual in (4, 0, 99):
            with self.assertRaises(ValueError):
                self._settle(receipt.id, actual_output_tokens=actual)
            self.assertEqual(self._usage_row(), usage_before)
            self.assertEqual(self._reservation_row(receipt.id), reservation_before)
        with self.assertRaises(ValueError):
            self._settle(uuid.uuid4().hex, actual_output_tokens=0)
        self.assertEqual(self._usage_row(), usage_before)
        self.assertEqual(self._count("card_stage_budget_reservations"), 1)

    def test_07_twenty_threads_reserving_max_ten_admit_exactly_ten(self):
        limits = budget.BudgetLimits(max_calls=20, max_input_chars=1000, max_output_tokens=100)
        successes, denials, failures, alive = self._race(
            20,
            lambda conn, index: budget.reserve(
                conn, OWNER, limits, day=DAY, input_chars=1, max_output_tokens=10,
            ),
        )
        self.assertEqual(failures, [])
        self.assertEqual(alive, [])
        self.assertEqual(len(successes), 10)
        self.assertEqual(denials, ["output_budget_exhausted"] * 10)
        self.assertEqual(len({receipt.id for receipt in successes}), 10)
        self.assertEqual(self._usage_row(), (10, 10, 0, 100))
        self.assertEqual(self._count("card_stage_budget_reservations"), 10)

    def test_08_concurrent_call_limit_admits_exact_count(self):
        limits = budget.BudgetLimits(max_calls=3, max_input_chars=1000, max_output_tokens=1000)
        successes, denials, failures, alive = self._race(
            16,
            lambda conn, index: budget.reserve(
                conn, OWNER, limits, day=DAY, input_chars=1, max_output_tokens=1,
            ),
        )
        self.assertEqual(failures, [])
        self.assertEqual(alive, [])
        self.assertEqual(len(successes), 3)
        self.assertEqual(denials, ["call_budget_exhausted"] * 13)
        self.assertEqual(self._usage_row(), (3, 3, 0, 3))

    def test_09_concurrent_input_limit_is_checked_atomically(self):
        limits = budget.BudgetLimits(max_calls=100, max_input_chars=30, max_output_tokens=1000)
        successes, denials, failures, alive = self._race(
            20,
            lambda conn, index: budget.reserve(
                conn, OWNER, limits, day=DAY, input_chars=6, max_output_tokens=1,
            ),
        )
        self.assertEqual(failures, [])
        self.assertEqual(alive, [])
        self.assertEqual(len(successes), 5)
        self.assertEqual(denials, ["input_budget_exhausted"] * 15)
        self.assertEqual(self._usage_row(), (5, 30, 0, 5))

    def test_10_concurrent_settlement_of_one_reservation_commits_exactly_once(self):
        receipt = self._reserve(max_output_tokens=10)
        outcomes, denials, failures, alive = self._race(
            12,
            lambda conn, index: budget.settle(conn, receipt.id, actual_output_tokens=5),
            expected_errors=(ValueError,),
        )
        self.assertEqual(failures, [])
        self.assertEqual(alive, [])
        self.assertEqual(len(outcomes), 1)
        self.assertEqual(outcomes[0], budget.Usage(OWNER, DAY_SCOPE, calls=1, input_chars=4, output_tokens=5))
        self.assertEqual(denials, ["ValueError"] * 11)
        self.assertEqual(self._usage_row(), (1, 4, 5, 0))
        row = self._reservation_row(receipt.id)
        self.assertIsNotNone(row[5])
        self.assertEqual(row[6], 5)

    def test_11_day_scope_uses_injected_clock_converted_to_utc(self):
        west = datetime(2026, 12, 29, 23, 30, tzinfo=timezone(timedelta(hours=-5)))
        east = datetime(2026, 12, 30, 0, 30, tzinfo=timezone(timedelta(hours=14)))
        self.assertEqual(budget.day_scope(lambda: west), "day:2026-12-30")
        self.assertEqual(budget.day_scope(lambda: east), "day:2026-12-29")
        self.assertEqual(budget.day_scope(lambda: 1_800_000_000.0), "day:2027-01-15")

        receipt = self._reserve(day=None, clock=lambda: west)
        self.assertEqual(receipt.scope, "day:2026-12-30")
        self.assertEqual(self._usage_row(scope="day:2026-12-30"), (1, 4, 0, 10))
        self.assertIsNone(self._usage_row(scope=DAY_SCOPE))

    def test_12_day_argument_forms_normalize_and_lifetime_is_accepted(self):
        forms = (
            (DAY, DAY_SCOPE),
            ("day:" + DAY, DAY_SCOPE),
            (date(2026, 12, 29), DAY_SCOPE),
            (datetime(2026, 12, 30, 0, 30, tzinfo=timezone(timedelta(hours=14))), "day:2026-12-29"),
            ("lifetime", "lifetime"),
        )

        def forbidden_clock():
            raise AssertionError("get_usage must not consult a clock when day is explicit")

        fixed = lambda: datetime(2027, 2, 1, 12, 0, tzinfo=timezone.utc)
        for index, (form, expected_scope) in enumerate(forms):
            owner = f"owner-{index}"
            untouched = budget.get_usage(self.conn, owner, day=form, clock=forbidden_clock)
            self.assertEqual(untouched, budget.Usage(character_id=owner, scope=expected_scope))
            receipt = self._reserve(owner=owner, day=form, clock=fixed, input_chars=2, max_output_tokens=3)
            self.assertEqual(receipt.scope, expected_scope)
            self.assertEqual(self._usage_row(owner=owner, scope=expected_scope), (1, 2, 0, 3))

    def test_13_new_utc_day_gets_fresh_quota_while_previous_day_remains(self):
        limits = budget.BudgetLimits(max_calls=1, max_input_chars=10, max_output_tokens=10)
        first = self._reserve(limits=limits, day="2026-12-29", input_chars=4, max_output_tokens=10)
        self._settle(first.id, actual_output_tokens=7)
        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, limits=limits, day="2026-12-29",
            input_chars=1, max_output_tokens=1,
        )
        self.assertEqual(self._usage_row(scope="day:2026-12-29"), (1, 4, 7, 0))

        second = self._reserve(limits=limits, day="2026-12-30", input_chars=4, max_output_tokens=10)
        self.assertEqual(second.scope, "day:2026-12-30")
        self._settle(second.id, actual_output_tokens=3)
        self.assertEqual(self._usage_row(scope="day:2026-12-29"), (1, 4, 7, 0))
        self.assertEqual(self._usage_row(scope="day:2026-12-30"), (1, 4, 3, 0))
        self.assertEqual(budget.get_usage(self.conn, OWNER, day="2026-12-30").calls, 1)
        self.assertEqual(budget.get_usage(self.conn, OWNER, day="2026-12-29").calls, 1)

    def test_14_lifetime_accumulates_across_days_and_is_isolated_from_daily_and_other_owners(self):
        limits = budget.BudgetLimits(max_calls=2, max_input_chars=100, max_output_tokens=50)
        day_one = lambda: datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        day_two = lambda: datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
        day_three = lambda: datetime(2026, 12, 31, 12, 0, tzinfo=timezone.utc)
        first = self._reserve(limits=limits, day="lifetime", clock=day_one)
        second = self._reserve(limits=limits, day="lifetime", clock=day_two)
        self.assertEqual((first.scope, second.scope), ("lifetime", "lifetime"))
        self.assertEqual(self._usage_row(scope="lifetime"), (2, 8, 0, 20))

        updated = self._settle(first.id, actual_output_tokens=3)
        self.assertEqual(updated, budget.Usage(OWNER, "lifetime", calls=2, input_chars=8, output_tokens=3, reserved_tokens=10))
        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, limits=limits, day="lifetime",
            clock=day_three, input_chars=1, max_output_tokens=1,
        )
        self.assertEqual(self._usage_row(scope="lifetime"), (2, 8, 3, 10))

        daily = self._reserve(limits=limits, day="2026-12-30", clock=day_two, input_chars=2, max_output_tokens=5)
        self.assertEqual(daily.scope, "day:2026-12-30")
        self.assertEqual(self._usage_row(scope="day:2026-12-30"), (1, 2, 0, 5))
        self.assertEqual(self._usage_row(scope="lifetime"), (2, 8, 3, 10))
        other = self._reserve(owner="character-b", limits=limits, day="lifetime", clock=day_two)
        self.assertEqual(self._usage_row(owner="character-b", scope="lifetime"), (1, 4, 0, 10))

    def test_15_lower_limits_deny_new_reservations_without_resetting_existing_usage(self):
        receipt = self._reserve(
            limits=budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=50),
            input_chars=10, max_output_tokens=8,
        )
        self._settle(receipt.id, actual_output_tokens=8)
        snapshot = self._usage_row()
        self.assertEqual(snapshot, (1, 10, 8, 0))

        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, limits=budget.BudgetLimits(1, 100, 100),
            input_chars=0, max_output_tokens=1,
        )
        self._assert_exceeded(
            "input_budget_exhausted", self._reserve, limits=budget.BudgetLimits(10, 19, 100),
            input_chars=10, max_output_tokens=1,
        )
        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, limits=budget.BudgetLimits(10, 100, 8),
            input_chars=0, max_output_tokens=1,
        )
        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, limits=budget.BudgetLimits(0, 0, 0),
            input_chars=0, max_output_tokens=1,
        )
        self.assertEqual(self._usage_row(), snapshot)

        allowed = self._reserve(limits=budget.BudgetLimits(2, 10, 9), input_chars=0, max_output_tokens=1)
        self.assertEqual(allowed.reserved_tokens, 1)
        self.assertEqual(self._usage_row(), (2, 10, 8, 1))

    def test_16_input_budget_checks_exact_boundary_and_rejects_negative_without_writes(self):
        limits = budget.BudgetLimits(max_calls=10, max_input_chars=10, max_output_tokens=100)
        self._reserve(limits=limits, input_chars=4, max_output_tokens=1)
        self.assertEqual(self._usage_row(), (1, 4, 0, 1))
        self._assert_exceeded(
            "input_budget_exhausted", self._reserve, limits=limits, input_chars=7, max_output_tokens=1,
        )
        with self.assertRaises(ValueError):
            self._reserve(limits=limits, input_chars=-1, max_output_tokens=1)
        self.assertEqual(self._usage_row(), (1, 4, 0, 1))

        self._reserve(limits=limits, input_chars=6, max_output_tokens=1)
        self.assertEqual(self._usage_row(), (2, 10, 0, 2))
        self._assert_exceeded(
            "input_budget_exhausted", self._reserve, limits=limits, input_chars=1, max_output_tokens=1,
        )
        self._reserve(limits=limits, input_chars=0, max_output_tokens=1)
        self.assertEqual(self._usage_row(), (3, 10, 0, 3))

    def test_17_output_budget_counts_committed_plus_reserved_and_matches_exact_boundary(self):
        limits = budget.BudgetLimits(max_calls=10, max_input_chars=100, max_output_tokens=15)
        first = self._reserve(limits=limits, input_chars=0, max_output_tokens=10)
        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, limits=limits, input_chars=0, max_output_tokens=6,
        )
        self.assertEqual(self._usage_row(), (1, 0, 0, 10))
        second = self._reserve(limits=limits, input_chars=0, max_output_tokens=5)
        self.assertEqual(self._usage_row(), (2, 0, 0, 15))
        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, limits=limits, input_chars=0, max_output_tokens=1,
        )
        self.assertEqual(self._usage_row(), (2, 0, 0, 15))

        self._settle(first.id, actual_output_tokens=4)
        self.assertEqual(self._usage_row(), (2, 0, 4, 5))
        third = self._reserve(limits=limits, input_chars=0, max_output_tokens=6)
        self.assertEqual(third.reserved_tokens, 6)
        self.assertEqual(self._usage_row(), (3, 0, 4, 11))
        self._settle(second.id, actual_output_tokens=1)
        self.assertEqual(self._usage_row(), (3, 0, 5, 6))
        self._settle(third.id, actual_output_tokens=6)
        self.assertEqual(self._usage_row(), (3, 0, 11, 0))

    def test_18_provider_overshoot_is_recorded_verbatim_not_clamped_and_blocks_future_reservations(self):
        limits = budget.BudgetLimits(max_calls=5, max_input_chars=100, max_output_tokens=10)
        first = self._reserve(limits=limits, max_output_tokens=6)
        second = self._reserve(limits=limits, max_output_tokens=4)
        updated = self._settle(first.id, actual_output_tokens=9)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=8, output_tokens=9, reserved_tokens=4))
        self.assertEqual(self._usage_row(), (2, 8, 9, 4))

        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, limits=limits, input_chars=0, max_output_tokens=1,
        )
        self.assertEqual(self._usage_row(), (2, 8, 9, 4))
        updated = self._settle(second.id, actual_output_tokens=4)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=8, output_tokens=13))
        self.assertEqual(self._usage_row(), (2, 8, 13, 0))
        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, limits=limits, input_chars=0, max_output_tokens=1,
        )

        exact = self._reserve(owner="character-exact", limits=limits, input_chars=0, max_output_tokens=10)
        self.assertEqual(self._settle(exact.id, actual_output_tokens=10).output_tokens, 10)
        self._assert_exceeded(
            "output_budget_exhausted", self._reserve, owner="character-exact", limits=limits,
            input_chars=0, max_output_tokens=1,
        )

    def test_19_invalid_settlement_inputs_leave_reservation_unfinalized_until_valid_zero_settlement(self):
        receipt = self._reserve(max_output_tokens=10)
        usage_before = self._usage_row()
        reservation_before = self._reservation_row(receipt.id)
        for actual in (-1, True, 1.5, "5", None, budget.MAX_SQLITE_INT + 1):
            with self.assertRaises(ValueError):
                self._settle(receipt.id, actual_output_tokens=actual)
            self.assertEqual(self._usage_row(), usage_before)
            self.assertEqual(self._reservation_row(receipt.id), reservation_before)
        for bad_id in (None, 123, "", "bad\nid", "x" * (budget.MAX_RESERVATION_ID_CHARS + 1)):
            with self.assertRaises(ValueError):
                self._settle(bad_id, actual_output_tokens=1)
        with self.assertRaises(ValueError):
            self._settle("0" * 32, actual_output_tokens=1)
        self.assertEqual(self._usage_row(), usage_before)
        self.assertEqual(self._reservation_row(receipt.id), reservation_before)

        updated = self._settle(receipt.id, actual_output_tokens=0)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=1, input_chars=4))
        row = self._reservation_row(receipt.id)
        self.assertIsNotNone(row[5])
        self.assertEqual(row[6], 0)
        self.assertIsNone(reservation_before[5])
        self.assertIsNone(reservation_before[6])

    def test_20_invalid_limits_owners_counters_days_limits_types_and_clocks_do_not_write(self):
        valid_limits = {"max_calls": 2, "max_input_chars": 20, "max_output_tokens": 20}
        for field, bad in (
            ("max_calls", -1), ("max_calls", True), ("max_calls", 1.0), ("max_calls", budget.MAX_SQLITE_INT + 1),
            ("max_input_chars", -1), ("max_input_chars", False), ("max_input_chars", budget.MAX_SQLITE_INT + 1),
            ("max_output_tokens", -1), ("max_output_tokens", True), ("max_output_tokens", budget.MAX_SQLITE_INT + 1),
        ):
            values = dict(valid_limits)
            values[field] = bad
            with self.assertRaises(ValueError):
                budget.BudgetLimits(**values)

        for owner in (None, "", "   ", "bad\x00id", "bad\nid", "x" * (budget.MAX_OWNER_CHARS + 1), "\ud800"):
            with self.assertRaises(ValueError):
                self._reserve(owner=owner)
            with self.assertRaises(ValueError):
                budget.get_usage(self.conn, owner, day=DAY)
        for bad_input in (-1, True, 1.5, "1", budget.MAX_SQLITE_INT + 1):
            with self.assertRaises(ValueError):
                self._reserve(input_chars=bad_input)
        for bad_output in (0, -1, True, 1.5, "1", budget.MAX_SQLITE_INT + 1):
            with self.assertRaises(ValueError):
                self._reserve(max_output_tokens=bad_output)
        for bad_limits in (None, valid_limits, object()):
            with self.assertRaises(ValueError):
                budget.reserve(self.conn, OWNER, bad_limits, day=DAY, input_chars=1, max_output_tokens=1)
        for bad_day in (
            "", "2026-02-30", "2026-2-3", "day:2026-12-29x", "lifetime:1", " 2026-12-29",
            12, True, datetime(2026, 12, 29, 12, 0), object(),
        ):
            with self.assertRaises(ValueError):
                self._reserve(day=bad_day)
        for bad_clock in (
            123, lambda: datetime(2026, 1, 1), lambda: True, lambda: float("nan"), lambda: float("inf"),
            lambda: "now", lambda: date(2026, 1, 1),
        ):
            with self.assertRaises(ValueError):
                self._reserve(clock=bad_clock)

        def broken_clock():
            raise RuntimeError("synthetic clock failure")

        with self.assertRaises(RuntimeError):
            self._reserve(clock=broken_clock)
        self.assertEqual(self._count("card_stage_usage"), 0)
        self.assertEqual(self._count("card_stage_budget_reservations"), 0)

    def test_21_storage_rejects_secret_bearing_keywords_and_contains_no_token_or_prompt_canary(self):
        lease_canary = "sk-synthetic-LEASE-TOKEN-CANARY-93be"
        prompt_canary = "SYNTHETIC_PROMPT-CANARY-71ad with private text"
        with self.assertRaises(TypeError):
            budget.reserve(
                self.conn, OWNER, self.LIMITS, day=DAY, input_chars=4, max_output_tokens=10,
                prompt=prompt_canary,
            )
        with self.assertRaises(TypeError):
            budget.reserve(
                self.conn, OWNER, self.LIMITS, day=DAY, input_chars=4, max_output_tokens=10,
                lease_token=lease_canary,
            )
        receipt = self._reserve()
        with self.assertRaises(TypeError):
            budget.settle(self.conn, receipt.id, actual_output_tokens=2, lease_token=lease_canary)
        self.assertIsNone(self._reservation_row(receipt.id)[5])
        self._settle(receipt.id, actual_output_tokens=2)

        dump = "\n".join(
            str(tuple(row))
            for table in ("card_stage_usage", "card_stage_budget_reservations")
            for row in self.conn.execute(f"SELECT * FROM {table}")
        )
        self.assertIn(receipt.id, dump)
        self.assertIn(DAY_SCOPE, dump)
        raw = b""
        for suffix in ("", "-wal", "-shm"):
            path = Path(str(self.db_path) + suffix)
            if path.exists():
                raw += path.read_bytes()
        for canary in (lease_canary, prompt_canary):
            self.assertNotIn(canary, dump)
            self.assertNotIn(canary.encode("utf-8"), raw)

    def test_22_existing_transaction_commit_keeps_reservation_and_changes_are_invisible_until_commit(self):
        self.conn.execute("CREATE TABLE outer_marker(value TEXT NOT NULL)")
        observer = self._open()
        self.conn.execute("BEGIN IMMEDIATE")
        self.conn.execute("INSERT INTO outer_marker(value) VALUES('outer-commit')")
        receipt = self._reserve(input_chars=4, max_output_tokens=10)
        self.assertTrue(self.conn.in_transaction)
        self.assertEqual(self._usage_row(), (1, 4, 0, 10))
        self.assertIsNotNone(self._reservation_row(receipt.id))
        self.assertEqual(observer.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 0)
        self.assertIsNone(
            observer.execute(
                "SELECT calls FROM card_stage_usage WHERE character_id = ? AND scope = ?", (OWNER, DAY_SCOPE)
            ).fetchone()
        )
        self.assertIsNone(
            observer.execute(
                "SELECT id FROM card_stage_budget_reservations WHERE id = ?", (receipt.id,)
            ).fetchone()
        )

        self.conn.execute("COMMIT")
        self.assertFalse(self.conn.in_transaction)
        self.assertEqual(observer.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 1)
        self.assertEqual(
            tuple(
                observer.execute(
                    "SELECT calls, input_chars, output_tokens, reserved_tokens FROM card_stage_usage"
                    " WHERE character_id = ? AND scope = ?", (OWNER, DAY_SCOPE),
                ).fetchone()
            ),
            (1, 4, 0, 10),
        )
        self.assertEqual(
            budget.get_usage(observer, OWNER, day=DAY),
            budget.Usage(OWNER, DAY_SCOPE, calls=1, input_chars=4, reserved_tokens=10),
        )
        self.assertEqual(self._reservation_row(receipt.id, conn=observer)[0], receipt.id)

    def test_23_existing_transaction_rollback_reverts_reservation_and_keeps_prior_committed_usage(self):
        self.conn.execute("CREATE TABLE outer_marker(value TEXT NOT NULL)")
        baseline = self._reserve(input_chars=2, max_output_tokens=5)
        self._settle(baseline.id, actual_output_tokens=3)
        usage_before = self._usage_row()
        baseline_before = self._reservation_row(baseline.id)
        self.assertEqual(usage_before, (1, 2, 3, 0))

        self.conn.execute("BEGIN IMMEDIATE")
        self.conn.execute("INSERT INTO outer_marker(value) VALUES('rolled-back')")
        tentative = self._reserve(input_chars=6, max_output_tokens=8)
        inside = budget.get_usage(self.conn, OWNER, day=DAY)
        self.assertEqual(inside, budget.Usage(OWNER, DAY_SCOPE, calls=2, input_chars=8, output_tokens=3, reserved_tokens=8))
        self.assertTrue(self.conn.in_transaction)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 1)
        self.conn.execute("ROLLBACK")

        self.assertFalse(self.conn.in_transaction)
        self.assertEqual(self._usage_row(), usage_before)
        self.assertEqual(self._reservation_row(baseline.id), baseline_before)
        self.assertIsNone(self._reservation_row(tentative.id))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 0)
        with self.assertRaises(ValueError):
            self._settle(tentative.id, actual_output_tokens=1)
        self.assertEqual(self._usage_row(), usage_before)

    def test_24_budget_denial_inside_existing_transaction_rolls_back_only_its_savepoint(self):
        self.conn.execute("CREATE TABLE outer_marker(value TEXT NOT NULL)")
        limits = budget.BudgetLimits(max_calls=1, max_input_chars=100, max_output_tokens=50)
        self.conn.execute("BEGIN IMMEDIATE")
        self.conn.execute("INSERT INTO outer_marker(value) VALUES('survive-denial')")
        receipt = self._reserve(conn=self.conn, limits=limits, input_chars=5, max_output_tokens=10)
        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, conn=self.conn, limits=limits,
            input_chars=1, max_output_tokens=1,
        )
        self.assertTrue(self.conn.in_transaction)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 1)
        self.assertEqual(self._usage_row(), (1, 5, 0, 10))
        self.assertEqual(self._count("card_stage_budget_reservations"), 1)
        self.conn.execute("COMMIT")

        observer = self._open()
        self.assertEqual(observer.execute("SELECT COUNT(*) FROM outer_marker").fetchone()[0], 1)
        self.assertEqual(self._usage_row(conn=observer), (1, 5, 0, 10))
        self.assertEqual(self._count("card_stage_budget_reservations", conn=observer), 1)
        self.assertEqual(self._reservation_row(receipt.id, conn=observer)[0], receipt.id)

    def test_25_audit_timestamps_use_injected_clock_and_reserve_reads_clock_once(self):
        times = iter((
            datetime(2026, 12, 29, 23, 59, 58, tzinfo=timezone.utc),
            datetime(2026, 12, 30, 0, 0, 5, tzinfo=timezone.utc),
        ))
        calls = []

        def clock():
            value = next(times)
            calls.append(value)
            return value

        receipt = self._reserve(day=None, max_output_tokens=10, clock=clock)
        self.assertEqual(len(calls), 1)
        self.assertEqual(receipt.scope, "day:2026-12-29")
        row = self._reservation_row(receipt.id)
        self.assertEqual(row[4], int(calls[0].timestamp()))
        self.assertIsNone(row[5])
        self.assertIsNone(row[6])

        updated = self._settle(receipt.id, actual_output_tokens=2, clock=clock)
        self.assertEqual(len(calls), 2)
        self.assertEqual(updated.output_tokens, 2)
        row = self._reservation_row(receipt.id)
        self.assertEqual(row[4], int(calls[0].timestamp()))
        self.assertEqual(row[5], int(calls[1].timestamp()))
        self.assertEqual(row[6], 2)

        moment = datetime(2027, 1, 15, 8, 0, 0, tzinfo=timezone.utc)
        epoch = moment.timestamp()
        self.assertEqual(budget.day_scope(lambda: epoch), "day:2027-01-15")
        epoch_receipt = self._reserve(owner="character-epoch", day=None, max_output_tokens=3, clock=lambda: epoch)
        self.assertEqual(epoch_receipt.scope, "day:2027-01-15")
        self.assertEqual(self._reservation_row(epoch_receipt.id)[4], int(moment.timestamp()))

    def test_26_different_character_owners_are_isolated_for_the_same_day(self):
        limits = budget.BudgetLimits(max_calls=1, max_input_chars=10, max_output_tokens=10)
        first = self._reserve(owner="character-a", limits=limits, input_chars=9, max_output_tokens=10)
        second = self._reserve(owner="character-b", limits=limits, input_chars=1, max_output_tokens=3)
        self.assertEqual(self._usage_row(owner="character-a"), (1, 9, 0, 10))
        self.assertEqual(self._usage_row(owner="character-b"), (1, 1, 0, 3))
        self._assert_exceeded(
            "call_budget_exhausted", self._reserve, owner="character-a", limits=limits,
            input_chars=0, max_output_tokens=1,
        )

        updated = self._settle(first.id, actual_output_tokens=5)
        self.assertEqual(updated, budget.Usage("character-a", DAY_SCOPE, calls=1, input_chars=9, output_tokens=5))
        self.assertEqual(self._usage_row(owner="character-a"), (1, 9, 5, 0))
        self.assertEqual(self._usage_row(owner="character-b"), (1, 1, 0, 3))
        self.assertEqual(self._reservation_row(second.id)[6], None)

    def test_27_inconsistent_stored_hold_aborts_settlement_atomically_until_repaired(self):
        receipt = self._reserve(max_output_tokens=10)
        self.conn.execute(
            "UPDATE card_stage_usage SET reserved_tokens = 4 WHERE character_id = ? AND scope = ?",
            (OWNER, DAY_SCOPE),
        )
        usage_before = self._usage_row()
        reservation_before = self._reservation_row(receipt.id)
        self.assertEqual(usage_before, (1, 4, 0, 4))

        with self.assertRaises(ValueError):
            self._settle(receipt.id, actual_output_tokens=2)
        self.assertEqual(self._usage_row(), usage_before)
        self.assertEqual(self._reservation_row(receipt.id), reservation_before)

        self.conn.execute(
            "UPDATE card_stage_usage SET reserved_tokens = 10 WHERE character_id = ? AND scope = ?",
            (OWNER, DAY_SCOPE),
        )
        updated = self._settle(receipt.id, actual_output_tokens=7)
        self.assertEqual(updated, budget.Usage(OWNER, DAY_SCOPE, calls=1, input_chars=4, output_tokens=7))
        self.assertEqual(self._usage_row(), (1, 4, 7, 0))


if __name__ == "__main__":
    unittest.main()
