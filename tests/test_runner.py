import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from client.engine.runner import Runner, RunnerError, _script_view


def schema(name="x", dtype="integer", **kwargs):
    return {
        "type": "object",
        "required": [name],
        "additionalProperties": False,
        "properties": {name: {"type": dtype, "description": "测试参数", **kwargs}},
    }


def step(body='return {"x": inputs["x"] + 1}', **fields):
    return dict(
        {
            "kind": "step",
            "uuid": "step-a",
            "version": "1.0.0",
            "input_schema": schema(),
            "output_schema": schema(),
            "code": "def execute(inputs, context):\n    " + body,
        },
        **fields,
    )


def node(child, name, source=None):
    binding = {"source": "input", "path": "/x"}
    if source:
        binding = {"source": "node", "node": source, "path": "/x"}
    return {
        "id": name,
        "uuid": child["uuid"],
        "version": child["version"],
        "depends_on": [source] if source else [],
        "bindings": {"x": binding},
    }


def graph(*nodes, kind="workflow", uid="wf-1"):
    return {
        "kind": kind,
        "uuid": uid,
        "version": "1.0.0",
        "nodes": list(nodes),
        "input_schema": schema(),
        "output_schema": schema(),
        "outputs": {"x": {"source": "node", "node": nodes[-1]["id"], "path": "/x"}},
    }


class RunnerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.catalog = {}
        self.runner = Runner(self.work, lambda u, v: self.catalog[u])

    def register(self, *items):
        self.catalog.update({item["uuid"]: item for item in items})

    def assert_code(self, code, spec, inputs=None):
        with self.assertRaises(RunnerError) as caught:
            self.runner.run(spec, {"x": 10} if inputs is None else inputs)
        self.assertEqual(caught.exception.code, code)

    def test_file_writer_gets_persistent_project_or_custom_output_directory(self):
        spec = step(
            'from pathlib import Path\n    (Path(context["output_dir"]) / "result.txt").write_text("ok")\n    return inputs',
            capabilities=["file_write"],
        )
        for custom in ("", str(self.work / "custom")):
            with patch.dict(os.environ, WF_OUTPUT_DIR=custom):
                self.runner.run(spec, {"x": 1})
            folder = Path(custom) if custom else self.work / "outputs"
            self.assertEqual((folder / "result.txt").read_text(), "ok")

    def test_native_execution_from_local_catalog(self):
        from client.engine.cli import Local
        from client.demos.title import examples

        app = Local(self.work)
        self.addCleanup(app.db.engine.dispose)
        app.action({"action": "seed"})
        bot = examples()[-1]
        result = app.action(
            dict(
                action="run",
                uuid=bot["uuid"],
                version=bot["version"],
                confirmed=True,
                inputs={"text": "  hello   你好  "},
            )
        )
        self.assertEqual(result, {"result": "HELLO 你好"})

    def test_retries_require_idempotency(self):
        retry_once = (
            'if context["attempt"] == 1: raise ConnectionRefusedError()\n'
            "    return inputs"
        )
        spec = step(retry_once, max_retries=1, retry_interval_seconds=0)
        self.assert_code("CONNECTION_REFUSED", spec)
        spec["idempotent"] = True
        self.assertEqual(self.runner.run(spec, {"x": 2}), {"x": 2})

    def test_native_defaults_and_fresh_environment(self):
        spec = step(
            'import os; print("调试文本"); assert not os.getenv("APP_SECRET"); '
            'assert context["step_uuid"]=="step-a"; return {"x": inputs["x"]+1}',
            input_schema=schema(default=3),
        )
        with patch.dict(os.environ, APP_SECRET="secret"):
            self.assertEqual(self.runner.run(spec, {}), {"x": 4})
        self.assert_code("INPUT_VALIDATION_ERROR", spec, {"x": None})
        self.assertEqual(list((self.work / "temp").iterdir()), [])

    def test_plain_inputs_need_no_projection(self):
        ordinary = schema(dtype="array", items=schema("wf_key_1", "string"))
        self.assertIsNone(_script_view(ordinary)[1])
        data = {"x": [{"x-wf-alias": "wf_key_1", "value": "untouched"}]}
        plain = schema(dtype="array")
        echo = step("return inputs", input_schema=plain, output_schema=plain)
        self.assertEqual(self.runner.run(echo, data), data)

    def test_nested_aliases_are_local_to_the_worker(self):
        row = schema(
            "detail",
            "object",
            properties={
                "count": {"type": "integer", "x-wf-alias": "wf_key_12", "default": 1},
                "memo": {"type": "string"},
            },
            **{"x-wf-alias": "wf_key_1"},
        )
        records = schema(dtype="array", items=row)
        data = {
            "x": [
                {"detail": {"count": 3, "memo": "count"}},
                {"detail": {"memo": "wf_key_1"}},
            ]
        }
        expected = {
            "x": [
                {"wf_key_1": {"wf_key_12": 3, "memo": "count"}},
                {"wf_key_1": {"wf_key_12": 1, "memo": "wf_key_1"}},
            ]
        }
        generated = step(
            f'assert inputs == {expected!r}; return {{"x": 4}}',
            origin="generated",
            input_schema=records,
        )
        other = step(
            'return {"x": inputs["x"][0]["detail"]["count"]}',
            uuid="other",
            input_schema=schema(dtype="array"),
        )
        self.register(generated, other)
        flow = graph(node(generated, "generated"), node(other, "other"))
        flow["input_schema"] = schema(dtype="array")
        events, confirmed = [], []
        self.runner.on_event = events.append
        self.runner.confirm = lambda _, values: confirmed.append(values) is None
        self.assertEqual(self.runner.run(flow, data), {"x": 3})
        live = next(
            e
            for e in events
            if e["status"] == "running" and e["node_path"] == ["generated"]
        )
        self.assertEqual(live["inputs"], confirmed[0])
        self.assertEqual(
            confirmed[0]["x"][1]["detail"], {"count": 1, "memo": "wf_key_1"}
        )
        self.assertEqual(data["x"][1]["detail"], {"memo": "wf_key_1"})

    def test_input_aliases_reject_invalid_annotations_and_collisions(self):
        rule = {"type": "integer", "x-wf-alias": "wf_key_1"}
        fields = {"count": rule}
        spec = step(input_schema=schema(dtype="object", properties=fields))
        for alias in (None, 2, "wf_key_0", "wf_key_01", "wf_key_1\n", "other"):
            with self.subTest(alias=alias):
                rule["x-wf-alias"] = alias
                self.assert_code("STEP_FORMAT_ERROR", spec, {"x": {}})
        rule["x-wf-alias"] = "wf_key_1"
        for extra in (
            {"wf_key_1": 1, "count": 2},
            {"count": 2, "wf_key_1": 1},
            {"wf_key_1": 1},
        ):
            self.assert_code("INPUT_VALIDATION_ERROR", spec, {"x": extra})
        fields["other"] = dict(rule)
        self.assert_code("STEP_FORMAT_ERROR", spec, {"x": {}})
        self.assert_code(
            "STEP_FORMAT_ERROR", step(input_schema=schema(**{"x-wf-alias": "wf_key_1"}))
        )

    def test_aliases_preserve_file_recheck_after_confirmation(self):
        dest = self.work / "result.csv"
        target = {"type": "string", "format": "save-file", "x-wf-alias": "wf_key_1"}
        spec = step(
            input_schema=schema(dtype="object", properties={"dest": target}),
            confirm_required=True,
        )
        self.runner.confirm = lambda *_: dest.touch() is None
        self.assert_code("FILE_ALREADY_EXISTS", spec, {"x": {"dest": str(dest)}})

    def test_never_log_sensitive_material(self):
        private = "never-display-4345"
        spec = step(
            'raise RuntimeError(inputs["x"])', input_schema=schema(dtype="string")
        )
        self.assert_code("EXECUTION_ERROR", spec, {"x": private})
        log = (
            self.work / "logs" / (self.runner.last_execution_id + ".jsonl")
        ).read_text()
        self.assertNotIn(private, log)
        self.assertNotIn("RuntimeError", log)
        self.assertEqual(
            json.loads(log.splitlines()[-1])["error_code"], "EXECUTION_ERROR"
        )

    def test_serial_repeated_version_and_parent_io(self):
        inc = step()
        wf = graph(node(inc, "a"), node(inc, "b", "a"))
        bot = graph(
            node(wf, "first"), node(wf, "last", "first"), kind="assistant", uid="bot"
        )
        self.register(inc, wf)
        self.assertEqual(self.runner.run(bot, {"x": 2}), {"x": 6})

    def test_confirmed_step_only(self):
        marker = self.work / "allowed"
        spec = step(
            f"from pathlib import Path; Path({str(marker)!r}).touch(); return inputs",
            confirm_required=True,
        )
        self.assert_code("USER_CANCELLED", spec)
        self.runner.confirm = lambda *_: False
        self.assert_code("USER_CANCELLED", spec)
        self.assertFalse(marker.exists())
        self.runner.confirm = lambda s, i: i["x"] == 1
        self.assertEqual(self.runner.run(spec, {"x": 1}), {"x": 1})
        self.assertTrue(marker.exists())

    def test_output_and_dependency_guards(self):
        self.assert_code("OUTPUT_VALIDATION_ERROR", step('return {"x":"bad"}'))
        self.assert_code("SERIALIZATION_ERROR", step('return {"x":float("nan")}'))
        self.assert_code(
            "DEPENDENCY_MISSING",
            step(dependencies=[{"name": "missing_pkg_71008", "version": "1.2"}]),
        )
        self.assert_code("STEP_FORMAT_ERROR", step(code="a=5"))
        self.assert_code("PERMISSION_DENIED", step(status="disabled"))
        self.assert_code("PLATFORM_UNSUPPORTED", step(platforms=["nonsense"]))

    def test_preflight_rejects_mismatch_and_cycle_before_worker(self):
        child = step()
        self.register(child)
        g = graph(node(child, "n"))
        g["nodes"][0]["version"] = "3.0.0"
        self.assert_code("INTEGRITY_ERROR", g)
        self.assert_code("STEP_FORMAT_ERROR", graph(node(child, "n", "n")))

    def test_timeout_and_cancellation(self):
        spec = step("import time; time.sleep(5); return inputs", timeout_seconds=1)
        self.assert_code("TIMEOUT", spec)
        timer = threading.Timer(0.3, self.runner.cancel)
        timer.start()
        try:
            self.assert_code("USER_CANCELLED", spec)
        finally:
            timer.cancel()
        self.assertEqual(list((self.work / "temp").iterdir()), [])

    def test_assistant_parallel_branches_share_workspace(self):
        # Both branches must reach the barrier before either can finish.
        def branch(label, other):
            return step(
                "from pathlib import Path\n    import time\n"
                '    base = Path(context["workspace_dir"])\n'
                f'    (base / "{label}").touch()\n'
                f'    while not (base / "{other}").exists(): time.sleep(.02)\n'
                "    return inputs",
                timeout_seconds=3,
                uuid=label,
            )

        a, b = branch("A", "B"), branch("B", "A")
        x, y = graph(node(a, "go"), uid="x"), graph(node(b, "go"), uid="y")
        self.register(a, b, x, y)
        bot = graph(node(x, "x"), node(y, "y"), kind="assistant")
        self.assertEqual(self.runner.run(bot, {"x": 5}), {"x": 5})

    def test_mixed_assistant_waits_for_both_and_skips_join_on_failure(self):
        inc = step()
        first = graph(node(inc, "step"), uid="first")
        other = step('return {"x": inputs["x"] * 2}', uuid="twice")
        second = graph(node(other, "step"), uid="second")
        combine = step('return {"x": inputs["x"] + inputs["y"]}', uuid="sum")
        combine["input_schema"]["properties"]["y"] = schema()["properties"]["x"]
        combine["input_schema"]["required"].append("y")
        tail = graph(node(combine, "sum"), uid="last")
        tail["input_schema"] = combine["input_schema"]
        tail["nodes"][0]["bindings"]["y"] = {"source": "input", "path": "/y"}
        join = node(tail, "join", "left")
        join["depends_on"].append("right")
        join["bindings"]["y"] = {"source": "node", "node": "right", "path": "/x"}
        bot = graph(node(first, "left"), node(second, "right"), join, kind="assistant")
        self.register(inc, other, combine, first, second, tail)
        events = []
        self.runner.on_event = events.append
        self.assertEqual(self.runner.run(bot, {"x": 4}), {"x": 13})
        steps = [e["node_path"][0] for e in events if e["status"] == "step_success"]
        self.assertEqual(steps[-1], "join")
        self.assertCountEqual(steps[:2], ["left", "right"])
        events.clear()
        other["code"] = 'def execute(inputs, context):\n    raise ValueError("fail")'
        with self.assertRaises(RunnerError):
            self.runner.run(bot, {"x": 4})
        self.assertFalse(any(e["node_path"][:1] == ["join"] for e in events))

    def test_optional_mapping_does_not_create_null(self):
        optional = dict(schema(), required=[])
        leaf = step("return inputs", input_schema=optional, output_schema=optional)
        self.register(leaf)
        flow = graph(node(leaf, "process"))
        flow.update(input_schema=optional, output_schema=optional)
        self.assertEqual(self.runner.run(flow, {}), {})
        leaf["input_schema"] = schema(default=5)
        self.assertEqual(self.runner.run(flow, {}), {"x": 5})

    def test_desktop_is_serialized_and_prompts_are_not_bypassed(self):
        inc = step(capabilities=["desktop_control"])
        wf = graph(node(inc, "go"))
        self.register(inc, wf)
        bot = graph(node(wf, "left"), node(wf, "right"), kind="assistant")
        worker = self.runner._worker
        active = threading.Lock()

        def exclusive(*args):
            self.assertTrue(active.acquire(blocking=False))
            try:
                time.sleep(0.1)
                return worker(*args)
            finally:
                active.release()

        with patch.object(self.runner, "_worker", exclusive):
            self.assertEqual(self.runner.run(bot, {"x": 10}), {"x": 11})
        wf["nodes"][0]["confirm_required"] = True
        self.assert_code("USER_CANCELLED", bot)


if __name__ == "__main__":
    unittest.main()
