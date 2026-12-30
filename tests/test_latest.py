"""Client head selection, data upgrade and cleanup against a real SQLite store."""

from copy import deepcopy
import tempfile
import unittest
from unittest.mock import patch

from client.demos.title import examples, INPUTS, EXPECTED
from client.engine.cli import Local
from client.engine.latest import compact
from shared.database import now, uid


def ref(row):
    return dict(uuid=row["uuid"], version=row["version"])


class LatestTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.db = self.app.db
        self.addCleanup(self.db.engine.dispose)
        self.step, self.upper, self.flow, self.bot = examples()
        self.old = self.app.action(dict(action="seed"))

    def assert_clean(self, count):
        with self.db.session() as s:
            self.assertEqual(s.connection().exec_driver_sql("PRAGMA foreign_key_check").all(), [])
            ids = {row["id"] for row in self.db.resources(s).list()}
        self.assertEqual(len(ids), count)
        self.assertEqual({p.name for p in self.db.root.iterdir()}, ids)

    def test_upgrade_existing_library_once_and_relink_by_numeric_version(self):
        # Legacy workspaces can have a lower version saved more recently.
        with self.db.session(write=True) as s:
            repo = self.db.resources(s)
            for number in ("1.0.10", "1.0.9"):
                vid = repo.save(dict(self.step, version=number), self.app.owner)
                s.add(self.db.tables["t_local_origin"](
                    version_id=vid, origin_kind="generated", recorded_at=now()
                ))
            s.connection().exec_driver_sql("PRAGMA user_version=12")
        for _ in range(2):
            app = Local(self.db.home)
            self.addCleanup(app.db.engine.dispose)
            rows = app.action(dict(action="list"))
            self.assertEqual(len(rows), 4)
            item = next(r for r in rows if r["uuid"] == self.step["uuid"])
            self.assertEqual((item["version"], item["origin"]), ("1.0.10", "generated"))
            chain = app.action(dict(action="export", uuid=self.bot["uuid"], version="1.0.1"))
            self.assertEqual(chain[2]["nodes"][0]["version"], "1.0.10")
            self.assertEqual(chain[3]["nodes"][0]["version"], "1.0.1")
        self.assert_clean(4)

    def test_missing_script_does_not_retire_working_copy_or_block_startup(self):
        with self.db.session(write=True) as s:
            vid = self.db.resources(s).save(dict(self.step, version="1.0.1"), self.app.owner)
            s.add(self.db.tables["t_local_origin"](
                version_id=vid, origin_kind="local", recorded_at=now()
            ))
            s.connection().exec_driver_sql("PRAGMA user_version=12")
        (self.db.root / vid / "main.py").rename(self.db.home / "missing.py")
        app = Local(self.db.home)
        self.addCleanup(app.db.engine.dispose)
        self.assertEqual(app.action(dict(action="run", **ref(self.bot),
                                         inputs=INPUTS, confirmed=True)), EXPECTED)
        self.assert_clean(5)

    def test_updating_a_step_preserves_active_rounds_and_relinks_future_runs(self):
        assistant = deepcopy(self.bot)
        assistant["version"] = "1.1.0"
        loop = {"count": 2, "interval_seconds": 1}
        assistant["nodes"][0]["loop"] = loop
        self.app.action(dict(action="save", spec=assistant))
        rounds = []

        def after_round(event):
            if event["node_path"] == ["normalize"] and event["status"] == "success":
                rounds.append(event["iteration"])
            if event["status"] == "loop_wait":
                self.app.action(dict(action="save", spec=dict(
                    self.step, version="1.1.0",
                    code='def execute(inputs, context): return {"result": "new"}',
                )))

        result = self.app.action(dict(action="run", **ref(assistant), inputs=INPUTS,
                                      confirmed=True, _on_event=after_round))
        self.assertEqual(rounds, [1, 2])
        self.assertEqual(result, EXPECTED)
        self.assert_clean(4)
        head = next(r for r in self.app.action(dict(action="list")) if r["uuid"] == assistant["uuid"])
        updated = self.app.action(dict(action="get", **ref(head)))
        self.assertEqual(updated["nodes"][0]["loop"], loop)
        self.assertEqual(updated["nodes"][0]["version"], "1.0.1")
        result = self.app.action(dict(action="run", **ref(head), inputs=INPUTS, confirmed=True))
        self.assertEqual(result, {"result": "NEW"})

    def test_update_during_run_uses_frozen_graph(self):
        changed = False

        def on_progress(event):
            nonlocal changed
            if not changed and event["status"] == "running":
                changed = True
                self.app.action(dict(action="save", spec=dict(
                    self.step, version="1.1.0",
                    code='def execute(inputs, context): return {"result": "changed"}',
                )))

        result = self.app.action(dict(action="run", **ref(self.bot), inputs=INPUTS,
                                      confirmed=True, _on_event=on_progress))
        self.assertTrue(changed)
        self.assertEqual(result, EXPECTED)
        self.assert_clean(4)
        result = self.app.action(dict(action="run", uuid=self.bot["uuid"], version="1.0.1",
                                      inputs=INPUTS, confirmed=True))
        self.assertEqual(result, {"result": "CHANGED"})

    def test_draft_cleanup_and_parent_restore(self):
        for item in (self.step, self.flow):
            self.app.action(dict(action="draftPut", kind=item["kind"], base=ref(item),
                                 document=dict(uuid=item["uuid"], name="尚未完成")))
        self.app.action(dict(action="save", base=ref(self.step),
                             spec=dict(self.step, version="1.0.1")))
        self.assertEqual(len(list((self.db.home / "drafts").glob("*.json"))), 1)
        restored = self.app.action(dict(action="draftGet", kind="workflow",
                                        base=dict(ref(self.flow), version="1.0.1")))
        self.assertEqual(restored["document"]["name"], "尚未完成")
        with self.assertRaisesRegex(ValueError, "已更新"):
            self.app.action(dict(action="save", base=ref(self.step),
                                 spec=dict(self.step, version="1.0.2")))
        self.assert_clean(4)

    def test_incompatible_dependency_is_private_until_replaced(self):
        step = deepcopy(self.step)
        step.update(version="1.1.0")
        step["input_schema"]["properties"]["text"]["format"] = "file"
        self.app.action(dict(action="save", spec=step))
        rows = self.app.action(dict(action="list"))
        self.assertEqual(len(rows), 4)
        self.assertNotIn(ref(self.step), list(map(ref, rows)))
        self.assertEqual(self.app.action(dict(action="run", **ref(self.bot),
                                              inputs=INPUTS, confirmed=True)), EXPECTED)
        self.assert_clean(5)
        self.app.action(dict(action="save", spec=dict(self.step, version="1.2.0")))
        self.assert_clean(4)

    def test_same_display_name_and_rollback(self):
        other = dict(self.step, uuid=uid())
        self.app.action(dict(action="save", spec=other))
        self.app.action(dict(action="run", **ref(self.bot), inputs=INPUTS, confirmed=True))
        def fail(*args):
            compact(*args)
            raise RuntimeError("rollback")
        with patch("client.engine.cli.compact", fail), self.assertRaises(RuntimeError):
            self.app.action(dict(action="save", spec=dict(self.step, version="2.0.0")))
        self.assertEqual(self.app.action(dict(action="get", **ref(self.step))), self.step)
        self.assert_clean(5)
        self.app.action(dict(action="save", spec=dict(self.step, version="2.0.0")))
        with self.assertRaisesRegex(ValueError, "更新"):
            self.app.action(dict(action="save", spec=self.step))
        self.assertEqual(self.app.action(dict(action="get", **ref(other))), other)
        self.assert_clean(5)
