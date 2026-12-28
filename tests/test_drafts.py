import tempfile
import unittest
from uuid import uuid4

from client.engine.cli import Local
from client.demos.title import examples


class DraftTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.local = Local(tmp.name)
        self.addCleanup(self.local.db.engine.dispose)

    def test_autosave_resume_and_commit(self):
        app = self.local
        slot = dict(kind="assistant")
        doc = dict(uuid=str(uuid4()), name="", graph={"nodes": [{"x": 10, "y": 20}]})
        app.action(dict(action="draftPut", document=doc, **slot))
        doc["name"] = "修改"
        app.action(dict(action="draftPut", document=doc, **slot))
        self.assertEqual(app.action(dict(action="list")), [])
        reopened = Local(app.db.home)
        self.addCleanup(reopened.db.engine.dispose)
        self.assertEqual(
            reopened.action(dict(action="draftGet", **slot))["document"], doc
        )
        self.assertEqual(len(list((app.db.home / "drafts").glob("*.json"))), 1)
        app.action(dict(action="seed"))
        spec = dict(examples()[-1], uuid=doc["uuid"])
        app.action(dict(action="save", spec=spec))
        app.action(dict(action="draftDelete", **slot))
        self.assertIsNone(app.action(dict(action="draftGet", **slot)))
        self.assertEqual(
            app.action(dict(action="get", uuid=doc["uuid"], version="1.0.0")), spec
        )

    def test_draft_cannot_change_revision_or_export(self):
        app = self.local
        app.action(dict(action="seed"))
        spec = examples()[0]
        ref = dict(uuid=spec["uuid"], version=spec["version"])
        doc = dict(uuid=spec["uuid"], name="临时修改", code="unsaved")
        app.action(dict(action="draftPut", kind="step", base=ref, document=doc))
        self.assertIsNone(app.action(dict(action="draftGet", kind="step")))
        self.assertEqual(app.action(dict(action="export", **ref)), [spec])
        app.action(dict(action="draftDelete", kind="step", base=ref))
        self.assertEqual(app.action(dict(action="get", **ref)), spec)
