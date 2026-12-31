"""Deleting one local card must never cascade through a workflow graph."""

import tempfile
import unittest
from unittest.mock import patch

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.latest import _remove
from shared.database import uid


def ref(row):
    return dict(uuid=row["uuid"], version=row["version"])


class RemovalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.db = self.app.db
        self.addCleanup(self.db.engine.dispose)
        self.a, self.b, self.flow, self.bot = examples()

    def action(self, action, **args):
        return self.app.action(dict(action=action, **args))

    def remove(self, spec):
        self.assertIsNone(self.action("resourceDelete", **ref(spec)))

    def check(self, *expected):
        self.assertCountEqual([ref(r) for r in self.action("list")], list(map(ref, expected)))
        with self.db.session() as s:
            self.assertFalse(s.connection().exec_driver_sql("PRAGMA foreign_key_check").all())
            repo = self.db.resources(s)
            self.assertCountEqual((p.name for p in self.db.root.iterdir()),
                                  (r["id"] for r in repo.list()))
            for spec in expected:
                self.assertEqual(repo.load(spec["uuid"], spec["version"]), spec)

    def test_delete_each_kind_in_order_without_removing_children(self):
        self.action("seed")
        with self.assertRaisesRegex(ValueError, self.flow["name"]):
            self.remove(self.a)
        with self.assertRaisesRegex(ValueError, self.bot["name"]):
            self.remove(self.flow)
        self.check(*examples())
        self.remove(self.bot)
        self.check(self.a, self.b, self.flow)
        self.remove(self.flow)
        self.check(self.a, self.b)
        self.remove(self.a)
        self.remove(self.b)
        self.check()
        with self.db.session() as s:
            self.assertFalse(s.query(self.db.tables["t_resource"]).count())

    def test_generated_same_name_stale_selection_and_transaction_rollback(self):
        other = dict(self.a, uuid=uid())
        new = dict(self.a, version="1.0.1")
        self.action("save", spec=self.a)
        self.action("save", spec=other)
        self.action("save", spec=new, generated=True)
        with self.assertRaisesRegex(ValueError, "已更新"):
            self.remove(self.a)

        def abort(*args):
            _remove(*args)
            raise RuntimeError("rollback")

        with patch("client.engine.removal._remove", abort), self.assertRaises(RuntimeError):
            self.remove(new)
        self.check(new, other)
        self.remove(new)
        self.check(other)
        with self.assertRaisesRegex(ValueError, "不可见"):
            self.remove(new)

    def test_only_the_owner_can_delete_and_history_is_independent(self):
        self.action("save", spec=self.a)
        with patch.object(self.app, "owner", uid()), self.assertRaisesRegex(ValueError, "权限"):
            self.remove(self.a)
        self.action("run", **ref(self.a), inputs={"text": " test "}, confirmed=True)
        history = self.action("history", **ref(self.a))
        self.assertTrue(history)
        self.remove(self.a)
        self.assertEqual(self.action("history", **ref(self.a)), history)
        self.check()

    def test_older_pinned_revision_remains_protected(self):
        self.action("seed")
        current = examples()[0]
        current["input_schema"]["properties"]["text"]["format"] = "file"
        current["version"] = "1.1.0"
        self.action("save", spec=current)
        with self.assertRaisesRegex(ValueError, self.flow["name"]):
            self.remove(current)
        self.check(current, self.b, self.flow, self.bot)
        self.remove(self.bot)
        self.remove(self.flow)
        self.remove(current)
        self.check(self.b)

    def test_protect_revision_and_uncommitted_canvas_references(self):
        self.action("save", spec=self.a)
        editing = dict(kind="step", base=ref(self.a))
        self.action("draftPut", **editing, document={"uuid": self.a["uuid"]})
        with self.assertRaisesRegex(ValueError, "未保存的草稿"):
            self.remove(self.a)
        self.action("draftDelete", **editing)
        for kind, data in (
            ("workflow", dict(graph=[ref(self.a)])),
            ("assistant", dict(graph=[], generatedWorkflows=[dict(nodes=[ref(self.a)])])),
        ):
            doc = dict(uuid=uid(), name="待完成", **data)
            self.action("draftPut", kind=kind, document=doc)
            with self.assertRaisesRegex(ValueError, "待完成"):
                self.remove(self.a)
            self.assertEqual(self.action("draftGet", kind=kind)["document"], doc)
            self.action("draftDelete", kind=kind)
        self.remove(self.a)
        self.check()
