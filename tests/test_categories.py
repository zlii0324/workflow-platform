"""Explicit names and category removal in a real account-scoped desktop library."""

import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from client.demos.title import examples
from client.engine.cli import Local
from shared.database import uid


def ref(row):
    return {field: row[field] for field in ("uuid", "version")}


class CategoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.db = self.app.db
        self.addCleanup(self.db.engine.dispose)

    def call(self, action, **fields):
        return self.app.action(dict(action=action, **fields))

    def test_no_defaults_empty_category_persists_and_can_be_removed(self):
        blank = dict(items=[], categories=[])
        self.assertEqual(self.call("list", includeCategories=True), blank)
        for name in ("  ", "general", "a\nb", "a" * 257, None, 7):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.call("categoryCreate", name=name)
        self.assertEqual(self.call("categoryCreate", name="  自定义  "),
                         dict(items=[], categories=["自定义"]))
        with self.assertRaisesRegex(ValueError, "已存在"):
            self.call("categoryCreate", name="自定义")
        self.assertEqual(self.call("list"), [])
        reopened = Local(self.db.home)
        self.addCleanup(reopened.db.engine.dispose)
        self.assertEqual(reopened.action(dict(action="list", includeCategories=True))["categories"], ["自定义"])
        self.assertEqual(reopened.action(dict(action="categoryDelete", name="自定义", expected=[])), blank)
        self.assertEqual(self.call("list", includeCategories=True), blank)

    def test_upgrade_preserves_existing_labels_and_does_not_reveal_stale_index_rows(self):
        step = examples()[0]
        self.call("save", spec=step)
        self.call("save", spec=dict(step, version="1.0.1", category=" 单据 "))
        self.db.engine.dispose()
        with sqlite3.connect(self.db.file) as db:
            db.execute("ALTER TABLE t_category DROP COLUMN is_explicit")
        for _ in range(2):
            app = Local(self.db.home)
            self.addCleanup(app.db.engine.dispose)
            self.assertEqual(app.action(dict(action="list", includeCategories=True))["categories"], ["单据"])
        self.assertEqual(self.call("categoryCreate", name="空分类")["categories"], ["单据", "空分类"])

    def test_clear_category_relinks_once_and_preserves_drafts_and_origins(self):
        name = "季度审核"
        step, upper, workflow, assistant = examples()
        selected = []
        for spec in (step, upper, workflow, assistant):
            if spec is not upper:
                spec["category"] = name
                selected.append(ref(spec))
            self.call("save", spec=spec, generated=spec is step)
        doc = dict(uuid=step["uuid"], category=name, code="尚未保存的编辑")
        self.call("draftPut", kind="step", base=ref(step), document=doc)
        other = dict(uuid=uid(), category="另一个组", generatedSteps=[
            dict(uuid=uid(), category=name), dict(uuid=uid(), category="其他"),
        ])
        self.call("draftPut", kind="assistant", document=other)
        info = self.call("categoryDelete", name=name, expected=selected)
        self.assertEqual(info["categories"], [upper["category"]])
        heads = {r["uuid"]: r for r in info["items"]}
        self.assertEqual(len(heads), 4)
        self.assertEqual(heads[step["uuid"]]["origin"], "generated")
        for item in selected:
            row = heads[item["uuid"]]
            self.assertEqual((row["version"], row["category"]), ("1.0.1", "general"))
        exported = self.call("export", **ref(heads[assistant["uuid"]]))
        self.assertEqual(exported[1], upper)
        self.assertEqual(exported[2]["nodes"][0]["version"], "1.0.1")
        self.assertEqual(exported[3]["nodes"][0]["version"], "1.0.1")
        self.assertTrue(all("category" not in x for x in exported if x != upper))
        saved = self.call("draftGet", kind="step", base=ref(heads[step["uuid"]]))
        doc.pop("category")
        self.assertEqual(saved["document"], doc)
        other["generatedSteps"][0].pop("category")
        self.assertEqual(self.call("draftGet", kind="assistant")["document"], other)
        self.assertEqual(len(list(self.db.root.iterdir())), 4)
        self.assertEqual(len(list((self.db.home / "drafts").glob("*.json"))), 2)

    def test_stale_selection_and_partial_file_failure_roll_back(self):
        rows = self.call("seed")
        name = rows[0]["category"]
        refs = list(map(ref, rows))
        for bad in (None, [], refs[:-1], [refs[0]] * len(refs), [dict(version="1")] * len(refs)):
            with self.assertRaisesRegex(ValueError, "重新确认"):
                self.call("categoryDelete", name=name, expected=bad)
        self.call("draftPut", kind="step", document=dict(uuid=uid(), category=name))
        drafts = self.db.home / "drafts"
        previous = {p.name: p.read_bytes() for p in drafts.iterdir()}
        # Fail after writing the replacement draft, before committing the batch.
        from client.engine.drafts import clear_draft_category

        def fail(*args):
            clear_draft_category(*args)
            raise RuntimeError("rollback")

        with patch("client.engine.categories.clear_draft_category", fail), self.assertRaises(RuntimeError):
            self.call("categoryDelete", name=name, expected=refs)
        self.assertEqual(self.call("list"), rows)
        self.assertEqual({p.name: p.read_bytes() for p in drafts.iterdir()}, previous)
        self.assertEqual({p.name for p in self.db.root.iterdir()}, {r["id"] for r in rows})

    def test_only_selected_category_is_removed_and_dependents_keep_their_own(self):
        step, upper, workflow, assistant = examples()
        step["category"] = "仅一个步骤"
        for spec in (step, upper, workflow, assistant):
            self.call("save", spec=spec)
        info = self.call("categoryDelete", name=step["category"], expected=[ref(step)])
        self.assertEqual(info["categories"], [workflow["category"]])
        heads = {r["uuid"]: r for r in info["items"]}
        for spec in (workflow, assistant):
            row = heads[spec["uuid"]]
            self.assertEqual((row["version"], row["category"]), ("1.0.1", spec["category"]))
            self.assertEqual(self.call("get", **ref(row))["nodes"][0]["version"], "1.0.1")
        self.assertEqual(self.call("get", **ref(upper)), upper)
