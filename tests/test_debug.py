"""Exercise debug controls against real worker processes and immutable versions."""

import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.debug import Control, preview
from client.engine.runner import Runner, RunnerError


class DebugTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.steps = {s["uuid"]: s for s in examples()}
        self.flow = examples()[2]
        self.events = []
        self.control = Control(paused=True)

    def runner(self, debug=None, event=None):
        return Runner(
            self.home,
            lambda u, v: self.steps[u],
            control=self.control,
            debug=debug,
            on_event=event or self.events.append,
        )

    def test_step_then_resume(self):
        first, second = threading.Event(), threading.Event()

        def event(e):
            self.events.append(e)
            if e["status"] == "paused":
                (first if e["node_path"] == ["trim"] else second).set()

        with ThreadPoolExecutor(1) as pool:
            result = pool.submit(
                self.runner(event=event).run, self.flow, {"text": "  test  "}
            )
            try:
                self.assertTrue(first.wait(5))
                self.assertFalse(second.is_set())
                self.control.command("step")
                self.assertTrue(second.wait(5))
                self.assertEqual(
                    len([e for e in self.events if e["status"] == "step_success"]), 1
                )
                self.control.command("resume")
                self.assertEqual(result.result(timeout=5), {"result": "TEST"})
            finally:
                self.control.command("cancel")

    def test_parallel_failure_does_not_deadlock_paused_peers(self):
        bot = examples()[-1]
        bot["nodes"].append(dict(bot["nodes"][0], id="sibling"))
        self.steps[examples()[0]["uuid"]][
            "code"
        ] = 'def execute(inputs, context):\n    raise ValueError("sensitive")'
        with ThreadPoolExecutor(1) as pool:
            result = pool.submit(self.runner().run, bot, {"text": "fake"})
            self.control.command("step")
            try:
                with self.assertRaisesRegex(RunnerError, "EXECUTION_ERROR"):
                    result.result(timeout=5)
                self.assertTrue(self.control.cancelled.is_set())
                self.assertNotIn("sensitive", json.dumps(self.events))
                self.assertTrue(any(e.get("script_line") == 2 for e in self.events))
            finally:
                self.control.command("cancel")

    def test_only_and_from(self):
        self.control.command("resume")
        only = self.runner({"mode": "only", "node": "trim"})
        self.assertEqual(only.run(self.flow, {"text": "  test  "}), {"result": "test"})
        self.assertNotIn(["upper"], [e["node_path"] for e in self.events])
        start = self.runner(
            {"mode": "from", "node": "upper", "inputs": {"text": "  value "}}
        )
        self.assertEqual(
            start.run(self.flow, {"text": "ignore"}), {"result": "  VALUE "}
        )
        self.assertTrue(any(e["status"] == "skipped" for e in self.events))

    def test_from_incomplete_skipped_output_rejected_before_running(self):
        self.control.command("resume")
        self.flow["outputs"]["result"]["node"] = "trim"
        opts = {"mode": "from", "node": "upper", "inputs": {"text": "hello"}}
        with self.assertRaisesRegex(RunnerError, "INPUT_VALIDATION_ERROR"):
            self.runner(opts).run(self.flow, {"text": "abc"})
        self.assertFalse(any(e["status"] == "step_success" for e in self.events))
        opts["previous"] = {"trim": {"result": "provided"}}
        self.assertEqual(
            self.runner(opts).run(self.flow, {"text": "abc"}), {"result": "provided"}
        )

    def test_draft_no_publication_and_redacted_history(self):
        app = Local(self.home)
        self.addCleanup(app.db.engine.dispose)
        draft = examples()[0]
        draft["input_schema"]["properties"]["text"]["x-sensitive"] = True
        request = dict(uuid=draft["uuid"], version=draft["version"])
        result = app.action(
            dict(
                action="run",
                draft=draft,
                inputs={"text": "private-value"},
                confirmed=True,
                _on_event=self.events.append,
                **request,
            )
        )
        self.assertEqual(result["result"], "private-value")
        self.assertEqual(app.action({"action": "list"}), [])
        trace = app.action(dict(action="history", **request))
        self.assertEqual(len(trace), 1)
        self.assertNotIn("private-value", json.dumps(trace))
        self.assertTrue(
            any(e.get("inputs", {}).get("text") == "••••" for e in self.events)
        )
        self.assertEqual(
            preview(
                {"pin": "hidden"}, {"properties": {"pin": {"x-data-type": "secret"}}}
            ),
            {"pin": "••••"},
        )

    def test_candidates_are_read_only_and_exclude_unavailable_steps(self):
        app = Local(self.home)
        self.addCleanup(app.db.engine.dispose)
        a, b = examples()[:2]
        b["platforms"] = ["macos" if sys.platform == "win32" else "windows"]
        app.action(dict(action="save", spec=a, generated=True))
        app.action(dict(action="save", spec=b))
        rows = app.action(dict(action="llmCandidates", kind="step"))
        self.assertEqual([r["uuid"] for r in rows], [a["uuid"]])
        self.assertNotIn("code", rows[0])
        self.assertEqual(
            app.action(dict(action="validate", spec=examples()[2])), {"valid": True}
        )
        self.assertEqual(len(app.action(dict(action="list"))), 2)
