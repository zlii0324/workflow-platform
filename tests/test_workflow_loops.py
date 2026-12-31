"""Assistant workflow repeats use a single frozen graph and execution id."""

import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from client.demos.title import EXPECTED, INPUTS, examples
from client.engine.cli import Local
from client.engine.debug import Control
from client.engine.runner import Runner, RunnerError, _matches
from shared.branch_regex import compile_pattern


class RegexTests(unittest.TestCase):
    def test_nested_output_is_searched_as_is(self):
        rule = dict(op="regex", path="/state/subject", value=r"(?i)order\s*#\d+")
        subject = "回复：Order #842（已发货）"
        output = {"state": {"subject": subject}}
        self.assertTrue(_matches(rule, output))
        self.assertFalse(_matches(dict(rule, value="(?i)^order"), output))
        self.assertTrue(_matches(dict(rule, value=" "), output))
        self.assertEqual(output["state"]["subject"], subject)
        self.assertTrue(_matches(dict(rule, value="^$"), {"state": {"subject": ""}}))
        for state in ({}, {"subject": None}, {"subject": 0}, {"subject": ["Order #842"]}):
            self.assertFalse(_matches(dict(rule, value=".*"), {"state": state}))

    def test_regex_is_bounded_and_does_not_echo_bad_input(self):
        self.assertTrue(compile_pattern("测" * 1024).search("测" * 1024))
        self.assertIsNone(compile_pattern("(a+)+$").search("a" * 100000 + "!"))
        with self.assertRaisesRegex(ValueError, "正则表达式") as failure:
            compile_pattern("[private")
        self.assertNotIn("private", str(failure.exception))

    def test_missing_re2_does_not_disable_older_conditions(self):
        with patch.dict("sys.modules", re2=None):
            self.assertTrue(_matches(dict(op="eq", path="/status", value="ok"), {"status": "ok"}))
            with self.assertRaisesRegex(ValueError, "google-re2"):
                compile_pattern("ok")


class WorkflowLoopTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.app = Local(self.home)
        self.addCleanup(self.app.db.engine.dispose)
        self.first, self.second, self.flow, self.bot = examples()
        self.node = self.bot["nodes"][0]
        self.node["loop"] = {"count": 0, "interval_seconds": 1}
        self.events, self.prompts = [], []
        self.control = Control()
        self.request = dict(
            action="run", uuid=self.bot["uuid"], version=self.bot["version"],
            inputs=INPUTS, confirmed=True, interactive=True, loop=True,
            _control=self.control, _on_event=self.events.append,
        )

    def save(self):
        for item in (self.first, self.second, self.flow, self.bot):
            self.app.action(dict(action="save", spec=item))

    def append(self, name, source=None, count=None):
        node = dict(
            id=name, uuid=self.flow["uuid"], version=self.flow["version"],
            depends_on=[source] if source else [],
            bindings={"text": dict(source="node", node=source, path="/result")
                      if source else dict(source="input", path="/text")},
        )
        if count is not None:
            node["loop"] = dict(count=count, interval_seconds=1)
        self.bot["nodes"].append(node)
        return node

    def run_bot(self, **kwargs):
        # Also prevent a regression in cancellation from hanging the suite.
        timeout = threading.Timer(10, self.control.command, ["cancel"])
        timeout.start()
        try:
            return self.app.action(
                dict(self.request, **kwargs),
                confirm=lambda obj: self.prompts.append(obj["name"]) is None,
            )
        finally:
            timeout.cancel()

    def test_regex_routes_mail_through_a_join_and_exits(self):
        self.first["code"] = '''def execute(inputs, context):
    if context["node_path"][0] == "normalize":
        return {"result": ["newsletter", "", "回复：订单 #842", "quit"][context["iteration"] - 1]}
    if context["node_path"][0] == "report" and inputs["text"] != "回复：订单 #842":
        raise ValueError("Incorrect mail packet at the join")
    return {"result": inputs["text"]}
'''
        self.node["end_round"] = dict(op="regex", path="/result", value=r"^$|订单")
        self.node["exit_loop"] = dict(op="regex", path="/result", value=r"(?i)^quit$")
        analyze = self.append("analyze", "normalize")
        analyze["conditions"] = {"normalize": dict(op="regex", path="/result", value=r"订单\s*#\d+")}
        self.append("index", "normalize")["conditions"] = {"normalize": dict(op="always")}
        self.append("report", "analyze")["depends_on"].append("index")
        self.bot["outputs"]["result"]["node"] = "report"
        self.save()
        self.assertEqual(self.run_bot(), {})

        def rounds(name, status):
            return [e["iteration"] for e in self.events if e["node_path"] == [name] and e["status"] == status]

        self.assertEqual(rounds("index", "success"), [1, 3])
        self.assertEqual(rounds("analyze", "success"), [3])
        self.assertEqual(rounds("report", "success"), [3])
        self.assertEqual([e["iteration"] for e in self.events
                          if e["status"] == "loop_wait" and e.get("round_ended")], [2, 3])
        self.assertEqual(rounds("normalize", "loop_exit"), [4])

    def test_empty_workflow_restarts_at_its_first_step_after_interval(self):
        self.node["loop"]["count"] = 2
        self.request.pop("loop")
        self.append("analyze", "normalize")
        self.bot["outputs"]["result"]["node"] = "analyze"
        self.first["code"] = '''def execute(inputs, context):
    return {"result": str(context["iteration"]) + ":" + inputs["text"].strip()}
'''
        self.second["code"] = '''def execute(inputs, context):
    if context["iteration"] == 1:
        return {"result": "  "}
    return {"result": inputs["text"]}
'''
        self.save()
        self.assertEqual(self.run_bot(), {"result": "2:2:" + INPUTS["text"].strip()})
        self.assertEqual([(e["node_path"], e["iteration"]) for e in self.events
                          if e["status"] == "step_success"], [
            (["normalize", "trim"], 1), (["normalize", "upper"], 1),
            (["normalize", "trim"], 2), (["normalize", "upper"], 2),
            (["analyze", "trim"], 2), (["analyze", "upper"], 2),
        ])

    def test_each_output_reaches_successor_and_last_result_is_returned(self):
        self.node["loop"]["count"] = 2
        self.node["confirm_required"] = True
        self.second["confirm_required"] = True
        self.second["code"] = '''def execute(inputs, context):
    from pathlib import Path
    count = Path(context["workspace_dir"]) / "count"
    n = int(count.read_text()) + 1 if count.exists() else 1
    count.write_text(str(n))
    return {"result": inputs["text"] + str(n)}
'''
        self.append("next", "normalize", count=1)["confirm_required"] = True
        self.bot["outputs"]["result"]["node"] = "next"
        self.save()
        self.request.pop("loop")
        timeline = []

        def track(event):
            self.events.append(event)
            if len(event["node_path"]) == 1 and event["status"] in ("running", "success"):
                timeline.append((event["node_path"][0], time.monotonic()))

        self.assertEqual(self.run_bot(_on_event=track), {"result": "hello 本地工作流34"})
        self.assertEqual([name for name, _ in timeline], ["normalize", "normalize", "next", "next"] * 2)
        self.assertGreaterEqual(timeline[4][1] - timeline[3][1], 1)
        self.assertEqual(len({e["execution_id"] for e in self.events}), 1)
        self.assertEqual([e["outputs"]["result"] for e in self.events
                          if e["node_path"] == ["next"] and e["status"] == "success"],
                         ["hello 本地工作流12", "hello 本地工作流34"])
        self.assertEqual(self.prompts, [self.flow["name"], self.second["name"]] * 2)
        rounds = [e["iteration"] for e in self.events
                  if e["node_path"] == ["normalize"] and e["status"] == "running"]
        self.assertEqual(rounds, [1, 2])
        waiting, = [e for e in self.events if e["status"] == "loop_wait"]
        self.assertEqual(waiting["iteration"], 1)
        self.assertEqual(waiting["node_path"], ["normalize"])
        self.assertEqual(waiting["uuid"], self.flow["uuid"])
        self.assertNotIn("inputs", waiting)
        self.assertNotIn("outputs", waiting)
        for path in (["next"], ["next", "trim"], ["next", "upper"]):
            self.assertEqual([e["iteration"] for e in self.events if e["node_path"] == path
                              and e["status"] == "running"], [1, 2])

    def test_group_preserves_internal_edges_and_barriers_for_disconnected_members(self):
        # The upstream supplies just one member. The consumer reads only the
        # first member, but still has to wait for every member in each round.
        self.node["loop"].update(group="G_1-a", count=2)
        self.append("upstream")
        self.append("consumer", "normalize")
        self.append("serial", "normalize")["loop"] = dict(self.node["loop"])
        self.append("parallel", "upstream")["loop"] = dict(self.node["loop"])
        self.second["code"] = '''def execute(inputs, context):
    node = context["node_path"][0]
    if node == "normalize":
        return {"result": "round" + str(context["iteration"])}
    if node in ("serial", "consumer"):
        assert inputs["text"] == "round" + str(context["iteration"])
    return {"result": inputs["text"] + "-" + node}
'''
        self.bot["outputs"]["result"]["node"] = "consumer"
        self.save()
        self.request.pop("loop")
        self.assertEqual(self.run_bot(), {"result": "round2-consumer"})
        events = [(e["node_path"][0], e["status"], e.get("iteration"))
                  for e in self.events if len(e["node_path"]) == 1]
        self.assertEqual(events[:2], [("upstream", "running", None), ("upstream", "success", None)])
        self.assertEqual([e for e in events if e[1] == "loop_wait"], [("normalize", "loop_wait", 1)])
        for n in (1, 2):
            members = ("normalize", "serial", "parallel")
            self.assertLess(events.index(("normalize", "success", n)), events.index(("serial", "running", n)))
            for name in members:
                self.assertEqual(events.count((name, "running", n)), 1)
                self.assertLess(events.index((name, "success", n)), events.index(("consumer", "running", n)))
                if n == 2:
                    self.assertLess(events.index(("normalize", "loop_wait", 1)),
                                    events.index((name, "running", n)))
        self.assertLess(events.index(("consumer", "success", 1)), events.index(("normalize", "loop_wait", 1)))
        self.assertEqual([e["iteration"] for e in self.events
                          if e["node_path"] == ["parallel", "trim"] and e["status"] == "running"], [1, 2])
        history, = self.app.action(dict(
            action="history", uuid=self.bot["uuid"], version=self.bot["version"],
        ))
        for event in history["events"]:
            if event["node_path"] and event["node_path"][0] != "upstream":
                self.assertEqual(event["iteration"], 2)
            else:
                self.assertNotIn("iteration", event)

    def test_continuous_group_draft_samples_once_and_background_stops_at_shared_wait(self):
        self.node["loop"].update(group="g1", interval_seconds=86400)
        self.append("parallel")["loop"] = dict(self.node["loop"])
        self.append("next", "parallel")
        self.save()
        self.request.pop("loop")
        self.assertEqual(self.run_bot(draft=self.bot), EXPECTED)
        self.assertTrue(all(e["iteration"] == 1 for e in self.events if e["node_path"]))
        self.assertFalse(any(e["status"] == "loop_wait" for e in self.events))
        self.events.clear()

        def track(event):
            self.events.append(event)
            if event["status"] == "loop_wait":
                self.control.command("cancel")

        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(loop=True, _on_event=track)
        self.assertEqual(self.events[-2]["status"], "loop_wait")
        self.assertEqual(self.events[-2]["node_path"], ["normalize"])
        self.assertCountEqual([e["node_path"] for e in self.events if e["status"] == "success"],
                              [["normalize"], ["parallel"], ["next"]])
        self.assertTrue(all("inputs" not in e and "outputs" not in e for e in self.events))

    def test_exit_precedes_round_end_and_survives_history_compaction(self):
        self.node["exit_loop"] = dict(op="eq", path="/result", value="private-stop")
        self.node["end_round"] = dict(op="always")
        self.second["code"] = '''def execute(inputs, context):
    return {"result": "continue" if context["iteration"] == 1 else "private-stop"}
'''
        self.append("next", "normalize")["conditions"] = {"normalize": dict(op="always")}
        self.bot["outputs"]["result"]["node"] = "next"
        self.save()
        with patch("client.engine.runner._LOOP_JOURNAL_BYTES", 1):
            self.assertEqual(self.run_bot(), {})
        wait, = [e for e in self.events if e["status"] == "loop_wait"]
        self.assertEqual((wait["iteration"], wait["round_ended"]), (1, True))
        downstream = [e for e in self.events if e["node_path"] == ["next"]]
        self.assertEqual([(e["status"], e["iteration"]) for e in downstream],
                         [("running", 1), ("success", 1), ("skipped", 2)])
        self.assertLess(self.events.index(downstream[1]), self.events.index(wait))
        self.assertFalse(downstream[-1].get("round_ended"))
        history, = self.app.action(dict(action="history", uuid=self.bot["uuid"], version=self.bot["version"]))
        for events in (self.events, history["events"]):
            exited = [e for e in events if e.get("loop_exited")]
            self.assertCountEqual([(e["status"], e["node_path"], e.get("iteration")) for e in exited],
                                  [("loop_exit", ["normalize"], 2), ("skipped", ["next"], 2),
                                   ("success", [], None)])
            self.assertTrue(all("inputs" not in e and "outputs" not in e for e in events))
            self.assertNotIn("private-stop", str(events))
        self.assertEqual(self.events[-1]["status"], "success")
        self.assertFalse(self.control.cancelled.is_set())
        self.assertNotIn("private-stop", next((self.home / "logs").glob("*.jsonl")).read_text())
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_nested_exit_drains_parallel_workflows_and_discards_independent_timers(self):
        self.node["loop"].update(group="outer", interval_seconds=86400)
        self.append("member", "normalize")["loop"] = dict(self.node["loop"])
        self.append("inner", "member", count=0)["exit_loop"] = dict(op="ne", path="/result", value="")
        self.append("next", "inner")
        self.append("slow", count=0)
        self.append("afterSlow", "slow")
        self.append("timer", count=0)["loop"]["interval_seconds"] = 86400
        self.bot["outputs"]["result"]["node"] = "afterSlow"
        self.save()
        # Hold one dispatched workflow until the exit and keep another clock
        # waiting when the inner workflow returns. No scheduler sleeps needed.
        slow, waiting, exited = threading.Event(), threading.Event(), threading.Event()
        original = Runner._worker

        def worker(runner, spec, inputs, path, *args):
            if path == ["slow", "trim"]:
                slow.set()
                self.assertTrue(exited.wait(5))
            if path == ["inner", "trim"]:
                self.assertTrue(slow.wait(5) and waiting.wait(5))
            return original(runner, spec, inputs, path, *args)

        def track(event):
            self.events.append(event)
            if event["status"] == "loop_exit":
                exited.set()
            if event["status"] == "loop_wait" and event["node_path"] == ["timer"]:
                waiting.set()

        with patch.object(Runner, "_worker", worker):
            self.assertEqual(self.run_bot(_on_event=track), {})
        events = [(e["node_path"], e["status"]) for e in self.events]
        self.assertLess(events.index((["inner"], "loop_exit")), events.index((["slow"], "success")))
        self.assertEqual([p for p, status in events if status == "loop_wait"], [["timer"]])
        self.assertCountEqual([e["node_path"] for e in self.events if e["status"] == "skipped"
                               and e.get("loop_exited")], [["next"], ["afterSlow"], ["timer"]])
        self.assertEqual(events[-1], ([], "success"))
        self.assertTrue(self.events[-1]["loop_exited"])
        self.assertFalse(self.control.cancelled.is_set())

    def test_fully_skipped_continuous_group_retries_at_interval_until_cancel(self):
        fixed = self.append("fixed")
        self.bot["nodes"] = [fixed, self.node]
        self.node["loop"]["group"] = "g"
        self.node.update(depends_on=["fixed"], conditions={"fixed": dict(op="empty")})
        self.append("member", "normalize")["loop"] = dict(self.node["loop"])
        self.append("inner", "member", count=0)["loop"]["interval_seconds"] = 86400
        self.save()
        waits = []

        def track(event):
            self.events.append(event)
            if event["status"] == "loop_wait":
                waits.append(time.monotonic())
                if len(waits) == 2:
                    self.control.command("cancel")

        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(_on_event=track)
        self.assertEqual([(e["node_path"], e["iteration"], e.get("no_output")) for e in self.events
                          if e["status"] == "loop_wait"], [(["normalize"], n, True) for n in (1, 2)])
        self.assertGreaterEqual(waits[1] - waits[0], 0.98)
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "success"], [["fixed"]])
        self.assertEqual(self.events[-1]["status"], "cancelled")

    def test_draft_and_debug_exit_use_actual_successful_output_once(self):
        follow = self.append("check", "normalize")
        follow["exit_loop"] = dict(op="not_empty")
        self.append("later", "check")
        self.bot["outputs"]["result"]["node"] = "later"
        self.save()
        self.request.pop("loop")
        for options, expected in [
            (dict(draft=self.bot), {}),
            (dict(debug=dict(mode="from", node="check", inputs=INPUTS)), {}),
            (dict(debug=dict(mode="only", node="check")), EXPECTED),
        ]:
            self.events.clear()
            self.assertEqual(self.run_bot(**options), expected)
            self.assertFalse(any(e["status"] == "loop_wait" for e in self.events))
            self.assertEqual([(e["node_path"], e["iteration"]) for e in self.events
                              if e["status"] == "loop_exit"], [(["check"], 1)])
            self.assertTrue(self.events[-1]["loop_exited"])
        follow["exit_loop"] = dict(op="empty")
        self.events.clear()
        self.assertEqual(self.run_bot(draft=self.bot), EXPECTED)
        self.assertFalse(any(e["status"] in ("loop_wait", "loop_exit") for e in self.events))
        self.assertFalse(self.events[-1].get("loop_exited"))

    def test_exhausted_finite_parent_cannot_silently_stop_a_continuous_child(self):
        self.node["loop"]["count"] = 2
        self.node["end_round"] = dict(op="always")
        self.second["code"] = 'def execute(inputs, context):\n    return {"result": ""}\n'
        self.append("inner", "normalize", count=0)
        self.save()
        waits = []

        def track(event):
            self.events.append(event)
            if event["status"] == "loop_wait":
                waits.append((event["node_path"], time.monotonic()))
                if len(waits) == 3:
                    self.control.command("cancel")

        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(_on_event=track)
        self.assertEqual([path for path, _ in waits], [["normalize"], ["inner"], ["inner"]])
        self.assertGreaterEqual(waits[-1][1] - waits[-2][1], 0.98)
        self.assertFalse(any(e["status"] == "running" and e["node_path"] == ["inner"] for e in self.events))

    def test_round_end_drains_new_inputs_without_replaying_a_sleeping_inner_loop(self):
        self.node["loop"]["count"] = 2
        self.append("inner", "normalize", count=2)["loop"]["interval_seconds"] = 86400
        self.append("closing", "normalize")["end_round"] = dict(op="always")
        self.append("process", "closing", count=2)
        self.append("report", "process")
        self.bot["outputs"]["result"]["node"] = "report"
        self.save()
        self.request.pop("loop")
        waiting = threading.Event()
        original = Runner._worker

        def worker(runner, spec, inputs, path, *args):
            if path == ["closing", "trim"]:
                self.assertTrue(waiting.wait(5))
                waiting.clear()
            return original(runner, spec, inputs, path, *args)

        def track(event):
            self.events.append(event)
            if event["status"] == "loop_wait" and event["node_path"] == ["inner"]:
                waiting.set()

        with patch.object(Runner, "_worker", worker):
            self.assertEqual(self.run_bot(_on_event=track), EXPECTED)
        for name in ("inner", "process", "report"):
            self.assertEqual([e["iteration"] for e in self.events
                              if e["node_path"] == [name] and e["status"] == "success"], [1, 1])
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "loop_wait"],
                         [["inner"], ["normalize"], ["inner"]])

    def test_debug_from_does_not_reactivate_skipped_group_members(self):
        self.node["loop"].update(group="g1", count=2)
        self.append("start", "normalize")["loop"] = dict(self.node["loop"])
        self.append("sibling")["loop"] = dict(self.node["loop"])
        self.append("unreachable", "sibling")
        self.append("next", "start")
        self.save()
        self.request.pop("loop")
        debug = dict(mode="from", node="start", inputs=INPUTS, previous={"normalize": {"result": "old"}})
        self.assertEqual(self.run_bot(debug=debug), {"result": "old"})
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "loop_wait"], [["start"]])
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "success" and e["node_path"]],
                         [["start"], ["next"]] * 2)
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "skipped"],
                         [["normalize"], ["sibling"], ["unreachable"]])

    def test_group_settings_and_contracted_cycles_are_rejected_before_execution(self):
        for item in (self.first, self.second, self.flow):
            self.app.action(dict(action="save", spec=item))
        self.node["loop"]["group"] = "g1"
        with self.assertRaisesRegex(ValueError, "至少需要两个"):
            self.app.action(dict(action="validate", spec=self.bot))
        self.append("middle", "normalize")
        last = self.append("last", "middle")
        for name in ("", "2start", "g/1", "非法", "a" * 33, "g1\n", None, 1):
            self.node["loop"]["group"] = name
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "循环组标识"):
                self.app.action(dict(action="validate", spec=self.bot))
        self.node["loop"]["group"] = "g1"
        for changes in (dict(count=2), dict(interval_seconds=2)):
            last["loop"] = dict(self.node["loop"], **changes)
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "一致"):
                self.app.action(dict(action="validate", spec=self.bot))
        last["loop"] = dict(self.node["loop"])
        with self.assertRaisesRegex(ValueError, "环路"):
            self.app.action(dict(action="save", spec=self.bot))
        # Two disjoint edges A → B and C → D would require each group to
        # wait for the other when A/D and B/C are selected together.
        self.bot["nodes"] = [self.node]
        self.append("b", "normalize")["loop"] = dict(self.node["loop"], group="g2")
        self.append("c")["loop"] = dict(self.node["loop"], group="g2")
        self.append("d", "c")["loop"] = dict(self.node["loop"])
        with self.assertRaisesRegex(ValueError, "环路"):
            self.app.action(dict(action="save", spec=self.bot))
        self.assertFalse(self.events)

    def test_nested_group_restarts_once_per_outer_group_input(self):
        self.node["loop"].update(group="outer", count=2)
        self.append("outer2")["loop"] = dict(self.node["loop"])
        inner = dict(self.node["loop"], group="inner")
        self.append("inner1", "normalize")["loop"] = inner
        self.append("inner2", "outer2")["loop"] = inner
        self.append("report", "inner2")
        self.save()
        self.request.pop("loop")
        self.assertEqual(self.run_bot(), EXPECTED)
        for name in ("normalize", "outer2", "inner1", "inner2", "report"):
            actual = [e["iteration"] for e in self.events
                      if e["node_path"] == [name] and e["status"] == "success"]
            self.assertEqual(actual, [1, 2] if name in ("normalize", "outer2") else [1, 2, 1, 2])
        self.assertEqual([e["node_path"] for e in self.events if e["status"] == "loop_wait"],
                         [["inner1"], ["normalize"], ["inner1"]])

    def test_continuous_redacted_cancellable_and_bounded(self):
        self.node["confirm_required"] = self.first["confirm_required"] = True
        self.append("parse", "normalize")
        self.append("publish", "parse")
        self.second["code"] = '''def execute(inputs, context):
    from pathlib import Path
    node = context["node_path"][0]
    if node == "normalize":
        path = Path(context["temp_dir"]) / "mail"
        path.write_text(inputs["text"], encoding="utf-8")
        return {"result": str(path)}
    if node == "parse":
        return {"result": Path(inputs["text"]).read_text(encoding="utf-8")}
    with open(Path(context["workspace_dir"]) / "records", "a", encoding="utf-8") as f:
        print(inputs["text"], file=f)
    return {"result": inputs["text"]}
'''
        self.save()
        rounds = []

        def track(event):
            self.events.append(event)
            if event["node_path"] == ["normalize"] and event["status"] == "running":
                rounds.append(event["iteration"])
                self.assertFalse(list((self.home / "temp").rglob("mail")))
            if event["node_path"] == ["publish"] and event["status"] == "success":
                records, = (self.home / "temp").glob("run-*/records")
                self.assertEqual(records.read_text("utf-8").splitlines(), ["hello 本地工作流"] * len(rounds))
                if len(rounds) >= 2:
                    self.control.command("cancel")

        with patch("client.engine.runner._LOOP_JOURNAL_BYTES", 1):
            with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
                self.run_bot(_on_event=track)
        self.assertEqual(rounds, [1, 2])
        self.assertEqual(self.prompts, [])
        self.assertTrue(all("inputs" not in e and "outputs" not in e for e in self.events))
        self.assertFalse(list((self.home / "temp").iterdir()))
        log, = (self.home / "logs").glob("*.jsonl")
        records = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual([e["status"] for e in records if not e["node_path"]],
                         ["preparing", "running", "cancelled"])
        children = [e for e in records if e["node_path"]]
        self.assertEqual(len(children), 9)  # One final snapshot per workflow and step.
        self.assertTrue(all(e["iteration"] == 2 for e in children))
        self.assertNotIn("本地工作流", log.read_text(encoding="utf-8"))

    def test_join_pairs_rounds_and_reuses_only_the_final_value_of_a_shorter_loop(self):
        self.node["loop"]["count"] = 2
        self.append("other", count=3)
        join = self.append("join", "normalize")
        join["depends_on"].append("other")
        join["bindings"]["other"] = dict(source="node", node="other", path="/result")
        self.bot["outputs"]["result"]["node"] = "join"
        for item in (self.first, self.flow):
            item["input_schema"]["properties"]["other"] = dict(type="string", description="并行结果")
        self.flow["nodes"][0]["bindings"]["other"] = dict(source="input", path="/other")
        self.first["code"] = '''def execute(inputs, context):
    from pathlib import Path
    import time
    branch = context["node_path"][0]
    if branch == "join":
        return {"result": inputs["text"] + ":" + inputs["other"]}
    count = Path(context["workspace_dir"]) / branch
    n = int(count.read_text()) + 1 if count.exists() else 1
    if branch == "other" and n == 2:
        time.sleep(.15)
    count.write_text(str(n))
    return {"result": str(n)}
'''
        self.save()
        self.request.pop("loop")
        self.assertEqual(self.run_bot(), {"result": "2:3"})
        self.assertEqual([e["outputs"]["result"] for e in self.events
                          if e["node_path"] == ["join"] and e["status"] == "success"],
                         ["1:1", "2:2", "2:3"])
        self.assertEqual([e["iteration"] for e in self.events if
                          e["node_path"] == ["join", "trim"] and e["status"] == "step_success"],
                         [1, 2, 3])

    def test_nested_loop_resets_on_new_input_while_unaffected_nodes_run_once(self):
        self.node["loop"]["count"] = 2
        upstream = self.append("upstream")
        self.bot["nodes"] = [upstream, self.node]
        self.node.update(depends_on=["upstream"], bindings={
            "text": dict(source="node", node="upstream", path="/result"),
        })
        self.append("inner", "normalize", count=2)
        self.append("parallel", count=2)
        self.append("analysis", "inner")["depends_on"].append("parallel")
        self.append("independent")
        self.save()
        self.request.pop("loop")
        self.assertEqual(self.run_bot(), EXPECTED)
        calls = [e for e in self.events if e["status"] == "running" and len(e["node_path"]) == 1]
        seen = [(e["node_path"][0], e.get("iteration")) for e in calls]
        self.assertEqual(seen.count(("independent", None)), 1)
        seen.remove(("independent", None))
        self.assertEqual([n for key, n in seen if key == "parallel"], [1, 2])
        seen = [pair for pair in seen if pair[0] != "parallel"]
        self.assertEqual(seen, [("upstream", None)] + [
            item for n in (1, 2) for item in (
                ("normalize", n), ("inner", 1), ("analysis", 1),
                ("inner", 2), ("analysis", 2),
            )
        ])
        self.assertEqual([e["iteration"] for e in self.events if
                          e["node_path"] == ["analysis", "upper"] and e["status"] == "running"],
                         [1, 2, 1, 2])
        self.assertTrue(all("iteration" not in e for e in self.events if
                            e["node_path"][:1] in (["upstream"], ["independent"])))
        waits = [(e["node_path"][0], e["iteration"]) for e in self.events
                 if e["status"] == "loop_wait"]
        self.assertEqual(waits, [("inner", 1), ("normalize", 1), ("parallel", 1), ("inner", 1)])

    def test_interval_does_not_block_cancellation_or_other_branches(self):
        self.node["loop"]["interval_seconds"] = 86400
        self.bot["nodes"] = [dict(self.node, id="branch" + str(i)) for i in range(5)]
        self.bot["nodes"].append(dict(self.node, loop=dict(count=1, interval_seconds=1)))
        self.save()
        finished = set()

        def track(event):
            if len(event["node_path"]) == 1 and event["status"] == "success":
                finished.add(event["node_path"][0])
                if len(finished) == 6:
                    threading.Timer(0.1, self.control.command, ["cancel"]).start()

        started = time.monotonic()
        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(_on_event=track)
        self.assertEqual(len(finished), 6)
        self.assertLess(time.monotonic() - started, 9)

    def test_regular_run_rejected_and_draft_samples_once(self):
        self.append("next", "normalize")
        self.save()
        self.request.pop("loop")
        with self.assertRaisesRegex(RunnerError, "INVALID_ARGUMENT"):
            self.run_bot(debug={"paused": False})
        self.assertEqual(self.run_bot(draft=self.bot), EXPECTED)
        self.assertEqual([e["node_path"] for e in self.events
                          if e["status"] == "running" and len(e["node_path"]) == 1],
                         [["normalize"], ["next"]])
        self.assertTrue(all(e["iteration"] == 1 for e in self.events if e["node_path"]))
        self.assertFalse(any(e["status"] == "loop_wait" for e in self.events))

    def test_single_step_observes_every_consumer_and_can_cancel_in_interval(self):
        self.node["loop"].update(count=3, interval_seconds=86400)
        self.append("analysis", "normalize")
        self.save()
        self.request.pop("loop")
        self.control.command("pause")

        def track(event):
            self.events.append(event)
            if event["status"] == "paused":
                self.control.command("step")
            elif event["status"] == "loop_wait":
                self.control.command("cancel")

        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(_on_event=track, debug={"paused": True})
        self.assertEqual(
            [(e["node_path"], e["iteration"]) for e in self.events if e["status"] == "paused"],
            [([flow, step], 1) for flow in ("normalize", "analysis") for step in ("trim", "upper")],
        )
        self.assertEqual([e["status"] for e in self.events[-2:]], ["loop_wait", "cancelled"])
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_failed_consumer_stops_before_another_poll(self):
        self.append("analysis", "normalize")
        self.first["code"] = '''def execute(inputs, context):
    if context["node_path"][0] == "analysis" and context["iteration"] == 2:
        raise RuntimeError("failed downstream")
    return {"result": inputs["text"]}
'''
        self.save()
        with patch("client.engine.runner._LOOP_JOURNAL_BYTES", 1):
            with self.assertRaisesRegex(RunnerError, "EXECUTION_ERROR"):
                self.run_bot()
        self.assertEqual([e["node_path"] for e in self.events
                          if e["status"] == "running" and len(e["node_path"]) == 1],
                         [["normalize"], ["analysis"]] * 2)
        history, = self.app.action(dict(
            action="history", uuid=self.bot["uuid"], version=self.bot["version"],
        ))
        for records in (self.events, history["events"]):
            self.assertCountEqual(
                [(e["node_path"], e.get("iteration")) for e in records
                 if e.get("error_code") == "EXECUTION_ERROR"],
                [(["analysis", "trim"], 2), (["analysis"], 2), ([], 2)],
            )
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_history_keeps_the_final_iteration_without_a_recovered_error(self):
        self.node["loop"]["count"] = 2
        self.append("analysis", "normalize")
        self.first.update(idempotent=True, max_retries=1, retry_interval_seconds=0,
                          code='''def execute(inputs, context):
    if context["node_path"][0] == "analysis" and context["attempt"] == 1:
        raise ConnectionRefusedError()
    return {"result": inputs["text"]}
''')
        self.save()
        self.request.pop("loop")
        self.run_bot()
        self.assertEqual([e["iteration"] for e in self.events
                          if e.get("error_code") == "CONNECTION_REFUSED"], [1, 2])
        history, = self.app.action(dict(
            action="history", uuid=self.bot["uuid"], version=self.bot["version"],
        ))
        event, = [e for e in history["events"] if e["node_path"] == ["analysis", "trim"]]
        self.assertEqual((event["status"], event["iteration"], event["attempt"]),
                         ("step_success", 2, 2))
        self.assertNotIn("error_code", event)

    def test_no_unlimited_timeout_or_silent_retry(self):
        self.first.update(timeout_seconds=1, code="""def execute(inputs, context):
    import time
    assert 'long_running' not in context
    time.sleep(4)
    return {"result": inputs["text"]}
""")
        self.save()
        with self.assertRaisesRegex(RunnerError, "TIMEOUT"):
            self.run_bot()
        self.assertTrue(all(e["iteration"] == 1 for e in self.events if e["node_path"]))
        self.assertEqual(self.events[-1]["iteration"], 1)

    def test_failed_parallel_branch_cancels_running_loop(self):
        self.bot["nodes"].append(dict(self.node, id="fail", loop=dict(count=1, interval_seconds=1)))
        self.first["code"] = '''def execute(inputs, context):
    import time
    if context["node_path"][0] == "fail":
        raise RuntimeError("synthetic")
    time.sleep(30)
    return {"result": inputs["text"]}
'''
        self.save()
        with self.assertRaisesRegex(RunnerError, "EXECUTION_ERROR"):
            self.run_bot()
        self.assertTrue(self.control.cancelled.is_set())
        self.assertEqual(self.events[-1]["status"], "failed")
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_rejects_invalid_modes_and_unsafe_graph(self):
        self.first["capabilities"] = ["desktop_control"]
        self.save()
        for changes in (
            dict(confirmed=False), dict(loop=1), dict(draft=self.bot), dict(debug={}),
            dict(interactive=False), dict(resident=self.first), dict(remote={}),
            dict(connection={}), dict(_control=None), dict(uuid=self.flow["uuid"]),
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.run_bot(**changes)
        with self.assertRaisesRegex(ValueError, "桌面控制"):
            self.run_bot()
        self.assertEqual(self.events, [])

    def test_background_mode_requires_a_continuous_loop(self):
        self.node["loop"]["count"] = 2
        self.save()
        with self.assertRaisesRegex(ValueError, "持续循环"):
            self.run_bot()

    def test_loop_settings_are_checked_at_save(self):
        for item in (self.first, self.second, self.flow):
            self.app.action(dict(action="save", spec=item))
        for loop in (
            None, {}, {"count": 1}, {"count": 0, "interval_seconds": 1, "extra": 1},
            *[dict(count=n, interval_seconds=1) for n in (-1, False, 0.5, 10001)],
            *[dict(count=0, interval_seconds=n) for n in (0, True, 1.2, 86401)],
        ):
            self.node["loop"] = loop
            with self.subTest(loop=loop), self.assertRaisesRegex(ValueError, "循环"):
                self.app.action(dict(action="save", spec=self.bot))
        self.flow["nodes"][0]["loop"] = dict(count=3, interval_seconds=1)
        with self.assertRaisesRegex(ValueError, "仅可在助手"):
            self.app.action(dict(action="validate", spec=self.flow))

    def test_bundled_consent_is_bound_to_inspected_graph(self):
        self.node["loop"]["count"] = 1
        self.node["confirm_required"] = self.first["confirm_required"] = True
        self.save()
        self.request.pop("loop")
        scope = self.app.action(dict(
            action="inspect", uuid=self.bot["uuid"], version=self.bot["version"],
        ))["items"]
        hashes = [item["hash"] for item in scope]
        with self.assertRaisesRegex(ValueError, "执行范围"):
            self.run_bot(approvedHashes=hashes[1:])
        self.assertFalse(self.events)
        self.assertEqual(self.run_bot(approvedHashes=hashes), EXPECTED)
        self.assertFalse(self.prompts)
        self.assertFalse(any(e["status"] == "waiting" for e in self.events))
        with self.app.db.session() as session:
            consent = self.app.db.tables["t_run_consent"]
            rows = session.query(consent).filter_by(decision="accepted")
            self.assertCountEqual([row.content_hash for row in rows], hashes)

        # The same approval also avoids a duplicate listener dialog.
        self.assertEqual(self.run_bot(
            approvedHashes=hashes,
            resident=dict(uuid=self.second["uuid"], version=self.second["version"]),
        ), {})
        self.assertFalse(self.prompts)
        self.assertFalse(any(e["status"] == "waiting" for e in self.events))


if __name__ == "__main__":
    unittest.main()
