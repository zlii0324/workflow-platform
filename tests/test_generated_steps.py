"""AI can compose against unsaved steps without publishing or executing them."""

import tempfile
import unittest

from client.demos.title import EXPECTED, INPUTS, examples
from client.engine.cli import Local


class GeneratedStepsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.addCleanup(self.app.db.engine.dispose)
        a, b, self.flow, _ = examples()
        self.steps = [dict(s, confirm_required=True) for s in (a, b)]
        self.payload = dict(spec=self.flow, generatedSteps=self.steps)

    def test_validation_and_debug_keep_steps_private_until_save(self):
        app = self.app
        self.assertEqual(
            app.action(dict(action="validate", **self.payload)), {"valid": True}
        )
        self.assertEqual(app.action(dict(action="list")), [])
        confirmed = []
        result = app.action(
            dict(
                action="run",
                uuid=self.flow["uuid"],
                version=self.flow["version"],
                confirmed=True,
                draft=self.flow,
                generatedSteps=self.steps,
                inputs=INPUTS,
            ),
            confirm=lambda step: confirmed.append(step["name"]) is None,
        )
        self.assertEqual(result, EXPECTED)
        self.assertEqual(confirmed, [s["name"] for s in self.steps])
        self.assertEqual(app.action(dict(action="list")), [])
        app.action(dict(action="save", generated=True, **self.payload))
        rows = app.action(dict(action="list"))
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(row["origin"] == "generated" for row in rows))
        candidates = app.action(dict(action="llmCandidates", kind="step"))
        self.assertCountEqual(
            [c["name"] for c in candidates], [s["name"] for s in self.steps]
        )
        self.assertTrue(all("code" not in c for c in candidates))
        self.assertEqual(
            app.action(
                dict(action="get", uuid=self.flow["uuid"], version=self.flow["version"])
            ),
            self.flow,
        )

    def test_mixed_generated_and_saved_steps_preserve_identity(self):
        a, b = self.steps
        self.app.action(dict(action="save", spec=a))
        with self.assertRaisesRegex(ValueError, "已被使用"):
            self.app.action(dict(action="validate", **self.payload))
        self.app.action(dict(action="save", spec=self.flow, generatedSteps=[b]))
        rows = {row["uuid"]: row for row in self.app.action(dict(action="list"))}
        self.assertEqual(rows[a["uuid"]]["origin"], "local")
        self.assertEqual(rows[b["uuid"]]["origin"], "generated")

    def test_reject_unsafe_or_orphan_proposals_and_rollback_invalid_graph(self):
        a, b = self.steps
        for new in (
            [dict(a, confirm_required=False), b],
            [dict(a, idempotent=True), b],
            [a, a],
            [dict(a, uuid="57a74316-9368-4fe6-8866-c1d670d28e88"), b],
            [a, dict(b, code="not valid python !")],
        ):
            with self.assertRaises(ValueError):
                self.app.action(dict(action="save", spec=self.flow, generatedSteps=new))
        invalid = dict(self.flow, outputs={})
        with self.assertRaisesRegex(ValueError, "缺少映射"):
            self.app.action(dict(action="save", spec=invalid, generatedSteps=self.steps))
        self.assertEqual(self.app.action(dict(action="list")), [])
        self.assertEqual(list(self.app.db.root.glob("*/manifest.json")), [])
