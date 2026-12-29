"""Exercise assistant proposals in a disposable library with offline text steps."""

import tempfile
import unittest
from unittest.mock import patch

from client.demos.title import EXPECTED, INPUTS, examples
from client.engine.cli import Local
from client.engine.runner import RunnerError
from shared import resources
from shared.database import uid


class GeneratedAssistantTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.addCleanup(self.app.db.engine.dispose)
        a, b, self.flow, self.bot = examples()
        self.steps = [dict(step, confirm_required=True) for step in (a, b)]
        self.proposal = dict(generatedSteps=self.steps, generatedWorkflows=[self.flow])
        self.ref = dict(uuid=self.bot["uuid"], version=self.bot["version"])

    def assert_empty(self):
        self.assertEqual(self.app.action(dict(action="list")), [])
        self.assertEqual(list(self.app.db.root.iterdir()), [])
        with self.app.db.session() as s:
            for name in (
                "t_resource",
                "t_resource_version",
                "t_local_origin",
                "t_run_consent",
            ):
                self.assertEqual(s.query(self.app.db.tables[name]).count(), 0, name)

    def test_validate_debug_and_publish(self):
        app = self.app
        payload = dict(spec=self.bot, **self.proposal)
        self.assertEqual(
            app.action(dict(action="validate", **payload)), {"valid": True}
        )
        self.assert_empty()
        run = dict(action="run", inputs=INPUTS, confirmed=True, **self.ref)
        draft = dict(run, draft=self.bot, **self.proposal)
        with self.assertRaisesRegex(ValueError, "审阅并确认"):
            app.action(dict(draft, confirmed=False))
        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            app.action(draft, confirm=lambda _: False)
        prompts = []

        def confirm(step):
            prompts.append(step["name"])
            return True

        self.assertEqual(app.action(draft, confirm=confirm), EXPECTED)
        self.assertEqual(prompts, [s["name"] for s in self.steps])
        self.assert_empty()
        row = app.action(dict(action="save", generated=True, **payload))
        self.assertEqual(row["uuid"], self.bot["uuid"])
        rows = app.action(dict(action="list"))
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(r["origin"] == "generated" for r in rows))
        self.assertCountEqual(
            app.action(dict(action="export", **self.ref)),
            [*self.steps, self.flow, self.bot],
        )
        prompts.clear()
        self.assertEqual(app.action(run, confirm=confirm), EXPECTED)
        self.assertEqual(prompts, [s["name"] for s in self.steps])

    def test_mix_saved_and_generated_nodes_with_shared_step(self):
        a, b = self.steps
        self.app.action(dict(action="save", spec=a))
        saved = dict(
            self.flow,
            uuid=uid(),
            nodes=self.flow["nodes"][:1],
            outputs={"result": dict(source="node", node="trim", path="/result")},
        )
        self.app.action(dict(action="save", spec=saved))
        other = dict(self.flow, uuid=uid())
        node = self.bot["nodes"][0]
        bot = dict(
            self.bot,
            nodes=[
                node,
                dict(node, id="reuse", uuid=saved["uuid"]),
                dict(node, id="other", uuid=other["uuid"]),
            ],
        )
        self.app.action(
            dict(
                action="save",
                spec=bot,
                generated=True,
                generatedWorkflows=[self.flow, other],
                generatedSteps=[b],
            )
        )
        rows = self.app.action(dict(action="list"))
        self.assertEqual(len(rows), 6)
        origins = {r["uuid"]: r["origin"] for r in rows}
        for item in (saved, a):
            self.assertEqual(origins[item["uuid"]], "local")
        for item in (b, self.flow, other, bot):
            self.assertEqual(origins[item["uuid"]], "generated")

    def test_new_workflow_reuses_only_saved_steps_and_no_shadowing(self):
        for step in self.steps:
            self.app.action(dict(action="save", spec=step))
        with self.assertRaisesRegex(ValueError, "已被使用"):
            self.app.action(dict(action="validate", spec=self.bot, **self.proposal))
        req = dict(spec=self.bot, generatedWorkflows=[self.flow])
        self.app.action(dict(action="save", **req))
        with self.assertRaisesRegex(ValueError, "已被使用"):
            self.app.action(dict(action="validate", **req))
        with self.assertRaisesRegex(ValueError, "草稿"):
            self.app.action(dict(action="run", **self.ref, **self.proposal))
        with self.assertRaisesRegex(ValueError, "草稿"):
            self.app.action(
                dict(action="validate", spec=self.bot, generatedSteps=self.steps)
            )

    def test_identity_reserved_by_other_version_or_draft_cannot_be_reused(self):
        req = dict(action="validate", spec=self.bot, **self.proposal)
        slot = dict(kind="workflow")
        self.app.action(dict(action="draftPut", document=self.flow, **slot))
        with self.assertRaisesRegex(ValueError, "已被使用"):
            self.app.action(req)
        self.app.action(dict(action="draftDelete", **slot))
        self.app.action(dict(action="save", spec=dict(self.steps[0], version="2.0.0")))
        with self.assertRaisesRegex(ValueError, "已被使用"):
            self.app.action(req)

    def test_reject_orphaned_unsafe_and_malformed_children(self):
        a, b = self.steps
        flow = self.flow
        invalid = [
            dict(generatedWorkflows=None),
            dict(generatedWorkflows=[flow, flow]),
            dict(generatedWorkflows=[flow, dict(flow, uuid=uid())]),
            dict(generatedWorkflows=[dict(flow, kind="step")]),
            dict(generatedWorkflows=[dict(flow, version="2.0.0")]),
            dict(generatedWorkflows=[dict(flow, code=a["code"])]),
            dict(generatedWorkflows=[dict(flow, outputs={})]),
            dict(generatedWorkflows=[dict(flow, nodes=[None])]),
            dict(generatedSteps=[a, b, dict(a, uuid=uid())]),
            dict(generatedSteps=[a, dict(b, confirm_required=False)]),
            dict(generatedSteps=[a, dict(b, idempotent=True, max_retries=1)]),
            dict(generatedSteps=[a, dict(b, code="bad syntax !")]),
            dict(spec=dict(self.bot, uuid=a["uuid"])),
            dict(spec=flow),
        ]
        for i, changes in enumerate(invalid):
            for action in ("validate", "save"):
                req = dict(action=action, spec=self.bot, **self.proposal)
                with self.subTest(case=i, action=action), self.assertRaises(ValueError):
                    self.app.action({**req, **changes})
        self.assert_empty()

    def test_rollback_after_child_publication_removes_files_and_rows(self):
        publish = resources._publish
        written = []

        def fail_last(session, directory, manifest, script):
            if manifest["kind"] == "assistant":
                raise OSError("simulated write failure")
            publish(session, directory, manifest, script)
            written.append(manifest["kind"])

        with patch.object(resources, "_publish", fail_last):
            with self.assertRaisesRegex(OSError, "simulated write failure"):
                self.app.action(dict(action="save", spec=self.bot, **self.proposal))
        self.assertEqual(written, ["step", "step", "workflow"])
        self.assert_empty()

    def test_mixed_candidates_require_explicit_opt_in_and_trusted_children(self):
        self.app.action(dict(action="save", spec=self.bot, **self.proposal))

        def candidates(kind, **opts):
            return self.app.action(dict(action="llmCandidates", kind=kind, **opts))

        flows = candidates("workflow")
        steps = candidates("step")
        self.assertEqual([r["kind"] for r in flows], ["workflow"])
        self.assertEqual([r["kind"] for r in steps], ["step", "step"])
        self.assertEqual(candidates("workflow", includeSteps="true"), flows)
        self.assertEqual(candidates("step", includeSteps=True), steps)
        mixed = candidates("workflow", includeSteps=True)
        self.assertCountEqual(mixed, [*flows, *steps])
        self.assertTrue(all("code" not in r and "nodes" not in r for r in mixed))
        db = self.app.db
        a, b = self.steps
        with db.session(write=True) as s:
            vid = db.resources(s).version_id(a["uuid"], a["version"])
            origin = s.get(db.tables["t_local_origin"], vid)
            origin.origin_kind = "imported"
            origin.publisher_uuid = uid()
            origin.manifest_hash = "0" * 64
        remaining = candidates("workflow", includeSteps=True)
        self.assertEqual([r["uuid"] for r in remaining], [b["uuid"]])
        new_flow = dict(self.flow, uuid=uid())
        node = dict(self.bot["nodes"][0], uuid=new_flow["uuid"])
        with self.assertRaisesRegex(ValueError, "可信来源"):
            self.app.action(
                dict(
                    action="validate",
                    spec=dict(self.bot, nodes=[node]),
                    generatedWorkflows=[new_flow],
                )
            )
