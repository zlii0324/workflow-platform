"""Exercise empty assistant rounds with saved graphs and real step workers."""

from pathlib import Path
import tempfile
import threading
import time
import unittest

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.debug import Control
from client.engine.runner import RunnerError


def output(node, field="emails"):
    return dict(source="node", node=node, path="/" + field)


class EmptyRoundTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.app = Local(self.home)
        self.addCleanup(self.app.db.engine.dispose)
        self.events = []
        self.step, _, self.flow, self.bot = examples()
        emails = dict(type="array", items=dict(type="string"), description="邮件")
        fields = dict(emails=emails, count=dict(type="integer", description="数量"),
                      unread=dict(type="boolean", description="有未读邮件"))
        self.step["input_schema"] = self.flow["input_schema"] = dict(
            type="object", properties=dict(fields, other=emails),
        )
        self.step["output_schema"] = self.flow["output_schema"] = dict(
            type="object", properties=fields, required=["emails"],
        )
        self.flow["nodes"] = [dict(
            id="check", uuid=self.step["uuid"], version=self.step["version"],
            bindings={k: dict(source="input", path="/" + k)
                      for k in self.step["input_schema"]["properties"]},
        )]
        self.flow["outputs"] = {k: output("check", k) for k in fields}
        self.bot.update(
            nodes=[], input_schema=dict(type="object", description="无需输入"),
            output_schema=dict(type="object", properties=dict(emails=emails), required=["emails"]),
        )

    def add(self, name, source=None, *, other=None, field="emails", count=None, group=None,
            interval=1, condition=None):
        node = dict(
            id=name, uuid=self.flow["uuid"], version=self.flow["version"],
            depends_on=[n for n in (source, other) if n],
            bindings={field: output(source, field)} if source else {},
        )
        if other:
            node["bindings"]["other"] = output(other)
        if condition:
            node["conditions"] = {source: condition}
        if count is not None:
            node["loop"] = dict(count=count, interval_seconds=interval)
            if group:
                node["loop"]["group"] = group
        self.bot["nodes"].append(node)
        self.bot["outputs"] = dict(emails=output(name))

    def run_bot(self, *, continuous=False, draft=False, **responses):
        # A source returns one scripted packet per round. Other nodes just
        # forward their inputs, so stale packets are visible at the join.
        self.step["code"] = '''def execute(inputs, context):
    from pathlib import Path
    responses = %r
    name = context["node_path"][0]
    if name in responses:
        packet = responses[name][context.get("iteration", 1) - 1]
        if not packet["emails"]:
            Path(context["temp_dir"], "empty.poll").touch()
        return packet
    return {"emails": inputs.get("emails", []) + inputs.get("other", [])}
''' % responses
        for spec in (self.step, self.flow, self.bot):
            self.app.action(dict(action="save", spec=spec))
        control = Control()

        def track(event):
            self.events.append(dict(event, seen=time.monotonic()))
            if continuous and event["status"] == "loop_wait":
                threading.Timer(0.1, control.command, ["cancel"]).start()
            if event["node_path"] == ["poll"] and event["status"] == "running":
                self.assertFalse(list((self.home / "temp").rglob("empty.poll")))

        timeout = threading.Timer(15, control.command, ["cancel"])
        timeout.start()
        try:
            return self.app.action(dict(
                action="run", uuid=self.bot["uuid"], version=self.bot["version"],
                inputs={}, confirmed=True, interactive=True, _control=control,
                _on_event=track, **({"loop": True} if continuous else {}),
                **({"draft": self.bot} if draft else {}),
            ), confirm=lambda _: True)
        finally:
            timeout.cancel()

    def events_for(self, name, status):
        return [e for e in self.events if e["node_path"] == [name] and e["status"] == status]

    def test_empty_poll_waits_before_delivering_next_packet(self):
        self.add("poll", count=2)
        self.add("parse", "poll")
        self.add("report", "parse")
        packet = {"emails": ["new"]}
        self.assertEqual(self.run_bot(poll=[{"emails": []}, packet]), packet)
        wait, = self.events_for("poll", "loop_wait")
        self.assertTrue(wait["no_output"])
        self.assertEqual(wait["iteration"], 1)
        self.assertGreaterEqual(self.events_for("poll", "running")[1]["seen"]
                                - self.events_for("poll", "success")[0]["seen"], 1)
        for name in ("parse", "report"):
            skipped, = self.events_for(name, "skipped")
            self.assertTrue(skipped["no_output"])
            self.assertEqual(skipped["iteration"], 1)
            ran, = self.events_for(name, "running")
            self.assertEqual((ran["iteration"], ran["inputs"]), (2, packet))

    def test_all_empty_rounds_exhaust_count_without_required_assistant_output(self):
        self.add("poll", count=2)
        self.add("parse", "poll")
        self.assertEqual(self.run_bot(poll=[{"emails": []}] * 2), {})
        self.assertEqual([e["iteration"] for e in self.events_for("poll", "success")], [1, 2])
        self.assertEqual([e["iteration"] for e in self.events_for("parse", "skipped")], [1, 2])
        self.assertFalse(self.events_for("parse", "running"))
        self.assertEqual(len(self.events_for("poll", "loop_wait")), 1)
        self.assertEqual(self.events[-1]["status"], "success")

    def test_cancel_during_empty_background_wait(self):
        self.add("poll", count=0, interval=86400)
        self.add("parse", "poll")
        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.run_bot(continuous=True, poll=[{"emails": []}])
        wait, = self.events_for("poll", "loop_wait")
        self.assertTrue(wait["no_output"])
        self.assertFalse(self.events_for("parse", "running"))
        self.assertEqual(self.events[-1]["status"], "cancelled")
        self.assertLess(self.events[-1]["seen"] - wait["seen"], 5)
        self.assertTrue(all("inputs" not in e and "outputs" not in e for e in self.events))
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_empty_field_exits_before_an_explicit_empty_branch_or_wait(self):
        self.add("poll", count=0, interval=86400)
        self.bot["nodes"][-1]["exit_loop"] = dict(op="empty", path="/emails")
        self.add("on_empty", "poll", condition=dict(op="empty", path="/emails"))
        self.assertEqual(self.run_bot(continuous=True, poll=[{"emails": [], "count": 0}]), {})
        self.assertFalse(self.events_for("poll", "loop_wait"))
        self.assertFalse(self.events_for("on_empty", "running"))
        self.assertTrue(self.events_for("poll", "loop_exit")[0]["loop_exited"])
        self.assertTrue(self.events_for("on_empty", "skipped")[0]["loop_exited"])
        self.assertEqual(self.events[-1]["status"], "success")
        self.assertTrue(self.events[-1]["loop_exited"])

    def test_round_end_checks_mapped_data_even_on_always_and_restarts_the_group(self):
        self.add("start", count=2, group="mail")
        self.add("poll", "start", count=2, group="mail")
        self.bot["nodes"][-1]["end_round"] = dict(op="eq", path="/count", value=0)
        self.add("independent", count=2)
        self.add("process", "poll", condition=dict(op="always"))
        packet = {"emails": ["message"]}
        self.assertEqual(self.run_bot(
            start=[packet, packet], independent=[packet, packet],
            poll=[{"emails": [], "count": 0}, dict(packet, count=0)],
        ), packet)
        wait, = self.events_for("start", "loop_wait")
        self.assertTrue(wait["round_ended"])
        self.assertFalse(wait.get("no_output"))
        for name in ("start", "poll", "independent"):
            self.assertEqual([e["iteration"] for e in self.events_for(name, "running")], [1, 2])
        self.assertFalse(self.events_for("independent", "loop_wait")[0].get("round_ended"))
        self.assertTrue(self.events_for("process", "skipped")[0]["round_ended"])
        self.assertEqual([e["iteration"] for e in self.events_for("process", "running")], [2])
        self.assertGreaterEqual(self.events_for("start", "running")[1]["seen"]
                                - self.events_for("poll", "success")[0]["seen"], 1)

    def test_round_end_delivers_each_packet_before_waiting_and_omits_empty_fields(self):
        self.add("poll", count=3)
        self.bot["nodes"][-1]["end_round"] = dict(op="always")
        self.add("topic", "poll")
        self.add("priority", "poll", condition=dict(op="not_empty", path="/emails"))
        self.add("filtered", "poll", condition=dict(op="eq", path="/count", value=42))
        self.add("join", "topic", other="priority")
        self.bot["outputs"].update(raw=output("poll"), unread=output("poll", "unread"))
        schema = self.bot["output_schema"]
        schema["properties"].update(raw=schema["properties"]["emails"],
                                    unread=self.flow["output_schema"]["properties"]["unread"])
        schema["required"].extend(["raw", "unread"])
        packets = [{"emails": ["first"], "count": 1}, {"emails": [], "count": 0},
                   {"emails": ["third"], "count": 1}]
        result = self.run_bot(poll=packets)
        self.assertEqual(result, {"raw": ["third"], "emails": ["third", "third"]})
        self.assertEqual([(e["iteration"], e["outputs"]["emails"])
                          for e in self.events_for("join", "success")],
                         [(1, ["first", "first"]), (3, ["third", "third"])])
        for node in ("topic", "priority", "join"):
            skipped, = self.events_for(node, "skipped")
            self.assertTrue(skipped["round_ended"])
            self.assertEqual(skipped["iteration"], 2)
        self.assertFalse(self.events_for("filtered", "running"))
        self.assertTrue(self.events_for("filtered", "skipped")[0]["condition_unmet"])
        waits = self.events_for("poll", "loop_wait")
        self.assertTrue(all(e["round_ended"] for e in waits))
        self.assertFalse(waits[0].get("no_output"))
        self.assertTrue(waits[1]["no_output"])
        self.assertGreaterEqual(self.events_for("poll", "running")[1]["seen"]
                                - self.events_for("join", "success")[0]["seen"], 1)

    def test_empty_round_end_on_one_member_does_not_block_a_sibling_output(self):
        self.add("poll", count=0, group="mail")
        self.add("empty", count=0, group="mail")
        self.bot["nodes"][-1]["end_round"] = dict(op="empty", path="/emails")
        self.add("parse", "poll")
        self.add("join", "poll", other="empty")
        self.bot["outputs"] = dict(emails=output("parse"))
        packet = {"emails": ["new"]}
        self.assertEqual(self.run_bot(draft=True, poll=[packet], empty=[{"emails": []}]), packet)
        self.assertEqual(self.events_for("parse", "running")[0]["inputs"], packet)
        self.assertTrue(self.events_for("join", "skipped")[0]["round_ended"])

    def test_matched_round_end_checks_each_output_path_including_zero_and_false(self):
        self.add("poll", count=0)
        self.bot["nodes"][-1]["end_round"] = dict(op="empty", path="/emails")
        self.add("parse", "poll", condition=dict(op="always"))
        self.add("totals", "poll", field="count")
        self.add("flags", "poll", field="unread")
        self.bot["outputs"] = {name: output("poll", name) for name in ("emails", "count", "unread")}
        self.bot["output_schema"] = self.flow["output_schema"]
        result = self.run_bot(draft=True, poll=[{"emails": [], "count": 0, "unread": False}])
        self.assertEqual(result, {"count": 0, "unread": False})
        self.assertFalse(self.events_for("parse", "running"))
        self.assertEqual(self.events_for("totals", "running")[0]["inputs"], {"count": 0})
        self.assertEqual(self.events_for("flags", "running")[0]["inputs"], {"unread": False})

    def test_end_round_in_follower_skips_nested_loop_and_publishes_no_stale_result(self):
        self.add("poll", count=2)
        self.add("check", "poll")
        self.bot["nodes"][-1]["end_round"] = dict(op="empty", path="/emails")
        self.add("nested", "check", count=3, condition=dict(op="empty"))
        self.assertEqual(self.run_bot(poll=[{"emails": ["mail"]}] * 2,
                                      check=[{"emails": []}] * 2), {})
        self.assertFalse(self.events_for("nested", "running"))
        self.assertEqual(len(self.events_for("poll", "running")), 2)
        self.assertEqual(len(self.events_for("poll", "loop_wait")), 1)
        self.assertTrue(self.events[-1]["no_output"])

    def test_join_never_reuses_previous_packet_on_an_empty_branch(self):
        self.add("left", count=3)
        self.add("right", count=3)
        self.add("join", "left", other="right")
        result = self.run_bot(
            left=[{"emails": ["a1"]}, {"emails": []}, {"emails": ["a3"]}],
            right=[{"emails": [name]} for name in ("b1", "b2", "b3")],
        )
        self.assertEqual(result, {"emails": ["a3", "b3"]})
        self.assertEqual([(e["iteration"], e["outputs"]["emails"])
                          for e in self.events_for("join", "success")],
                         [(1, ["a1", "b1"]), (3, ["a3", "b3"])])
        skipped, = self.events_for("join", "skipped")
        self.assertEqual(skipped["iteration"], 2)
        self.assertTrue(skipped["no_output"])

    def test_empty_group_does_not_start_inner_loop_until_new_input(self):
        self.add("poll", count=2, group="mail")
        self.add("normalize", "poll", count=2, group="mail")
        self.add("inner", "normalize", count=2)
        self.add("report", "inner")
        result = self.run_bot(
            poll=[{"emails": []}, {"emails": ["new"]}],
            inner=[{"emails": []}, {"emails": ["done"]}],
        )
        self.assertEqual(result, {"emails": ["done"]})
        self.assertEqual([e["iteration"] for e in self.events_for("normalize", "running")], [2])
        self.assertEqual([e["iteration"] for e in self.events_for("inner", "running")], [1, 2])
        self.assertEqual([e["iteration"] for e in self.events_for("report", "running")], [2])
        self.assertEqual([(e["node_path"], e["iteration"], e.get("no_output"))
                          for e in self.events if e["status"] == "loop_wait"],
                         [(["poll"], 1, True), (["inner"], 1, True)])

    def test_only_bound_fields_matter_and_zero_and_false_are_data(self):
        self.add("poll", count=2)
        self.add("totals", "poll", field="count")
        self.add("flags", "poll", field="unread")
        self.add("parse", "poll")
        self.run_bot(poll=[{"emails": [], "count": 0, "unread": False}] * 2)
        self.assertFalse(self.events_for("parse", "running"))
        self.assertFalse(self.events_for("poll", "loop_wait")[0].get("no_output"))
        for name, expected in (("totals", {"count": 0}), ("flags", {"unread": False})):
            self.assertEqual([e["inputs"] for e in self.events_for(name, "running")], [expected] * 2)

    def test_non_loop_forwards_empty_array_as_usual(self):
        self.add("poll")
        self.add("parse", "poll")
        self.assertEqual(self.run_bot(poll=[{"emails": []}]), {"emails": []})
        ran, = self.events_for("parse", "running")
        self.assertEqual(ran["inputs"], {"emails": []})
        self.assertFalse(any(e.get("no_output") for e in self.events))

    def test_conditions_route_empty_and_nonempty_packets_including_last_round(self):
        self.add("poll", count=2)
        self.add("analyze", "poll", condition=dict(op="not_empty", path="/emails"))
        self.add("notify", "analyze", condition=dict(op="always"))
        self.add("on_empty", "poll", condition=dict(op="empty", path="/emails"))
        self.add("audit", "poll", condition=dict(op="always"))
        self.bot["outputs"] = dict(emails=output("notify"), fallback=output("on_empty"))
        schema = self.bot["output_schema"]
        schema["properties"]["fallback"] = schema["properties"]["emails"]
        schema["required"].append("fallback")
        result = self.run_bot(
            poll=[{"emails": ["first"]}, {"emails": [], "count": 0}],
            on_empty=[{"emails": []}, {"emails": ["none"]}],
        )
        self.assertEqual(result, {"fallback": ["none"]})
        for name, rounds in [("audit", [1, 2]), ("analyze", [1]), ("notify", [1]), ("on_empty", [2])]:
            self.assertEqual([e["iteration"] for e in self.events_for(name, "running")], rounds)
        history, = self.app.action(dict(action="history", uuid=self.bot["uuid"], version=self.bot["version"]))
        latest = {tuple(e["node_path"]): e for e in history["events"]}
        for name in ("analyze", "notify"):
            self.assertTrue(latest[(name,)]["condition_unmet"])
            self.assertNotIn((name, "check"), latest)

    def test_comparisons_filter_non_loop_branches_and_do_not_log_values(self):
        self.add("poll")
        for name, path, op, value in [
            ("zero", "/count", "eq", 0), ("positive", "/count", "ne", 0),
            ("false", "/unread", "eq", False), ("missing", "/unread", "ne", True),
        ]:
            self.add(name, "poll", condition=dict(op=op, path=path, value=value))
        self.assertEqual(self.run_bot(poll=[{"emails": ["private-mail"], "count": 0}]), {})
        self.assertEqual(len(self.events_for("zero", "running")), 1)
        for name in ("positive", "false", "missing"):
            self.assertTrue(self.events_for(name, "skipped")[0]["condition_unmet"])
        self.assertNotIn("private-mail", next((self.home / "logs").glob("*.jsonl")).read_text())


if __name__ == "__main__":
    unittest.main()
