"""File pickers describe paths. Only the executing user's run may supply them."""

import json
import tempfile
import unittest
from pathlib import Path

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.runner import Runner, RunnerError
from shared.protocol import validate


class FileFieldTests(unittest.TestCase):
    def test_file_schema_guards_and_older_widget_forms(self):
        step = examples()[0]
        prop = step["input_schema"]["properties"]["text"]
        for fields in [
            {"format": "file", "accept": [".xlsx", ".csv"], "default": ""},
            {"format": "save-file", "accept": "csv, *.tar.gz"},
            {"x-ui": {"widget": "save_file", "accept": ["csv"]}},
            {"x-data-type": "file"},
            {"format": "date", "default": "2026-12-28"},
        ]:
            with self.subTest(fields=fields):
                step["input_schema"]["properties"]["text"] = dict(prop, **fields)
                validate(step, None)
        file = dict(prop, format="file")
        for fields in [
            {"type": "integer"},
            {"accept": [".csv", 5]},
            {"accept": "../.csv"},
            {"accept": {"csv": 1}},
            {"default": r"C:\private\report.csv"},
            {"enum": ["/private/report.csv"]},
            {"examples": ["/private/report.csv"]},
        ]:
            step["input_schema"]["properties"]["text"] = dict(file, **fields)
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                validate(step, None)
        step["input_schema"]["properties"]["text"] = file
        step["output_schema"]["properties"]["result"]["format"] = "save-file"
        with self.assertRaisesRegex(ValueError, "save-file"):
            validate(step, None)

    def test_nested_paths_cannot_be_saved_as_defaults_or_constants(self):
        step, _, flow, _ = examples()
        field = step["input_schema"]["properties"]["text"]
        field.update(type="array", items={"type": "string", "format": "file"})
        step["input_schema"]["default"] = {"text": ["/private/path.csv"]}
        with self.assertRaisesRegex(ValueError, "运行时"):
            validate(step, None)
        del step["input_schema"]["default"]
        flow["nodes"][0]["bindings"]["text"] = dict(
            source="constant", value=["/private/path.csv"]
        )
        with self.assertRaisesRegex(ValueError, "运行时"):
            validate(flow, lambda u, v: step)

    def test_runtime_file_arrays_check_extensions_without_opening_paths(self):
        step = examples()[0]
        step["input_schema"]["properties"]["text"].update(
            type="array",
            items={
                "type": "string",
                "x-ui": {"widget": "file", "accept": "*.tar.gz, csv"},
            },
        )
        step["output_schema"]["properties"]["result"].update(
            format="file", accept=[".tar.gz"]
        )
        step["code"] = (
            'def execute(inputs, context):\n    return {"result": inputs["text"][0]}'
        )
        with tempfile.TemporaryDirectory() as home:
            runner = Runner(home, None)
            path = r"C:\private\report.TAR.GZ"
            self.assertEqual(runner.run(step, {"text": [path]}), {"result": path})
            for invalid in ("", "private.txt", "private\x00.csv"):
                with self.assertRaisesRegex(RunnerError, "INPUT_VALIDATION_ERROR"):
                    runner.run(step, {"text": [path, invalid]})
            with self.assertRaisesRegex(RunnerError, "OUTPUT_VALIDATION_ERROR"):
                runner.run(step, {"text": ["private.csv"]})

    def test_save_file_rechecked_after_confirmation_before_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "result.txt"
            step = dict(examples()[0], confirm_required=True)
            step["input_schema"]["properties"]["text"].update(
                type="array", items={"type": "string", "format": "save-file"}
            )
            step["code"] = (
                "def execute(inputs, context):\n"
                "    with open(inputs['text'][0], 'w') as f: f.write('changed')\n"
                "    return {'result': 'done'}"
            )

            def approve(spec, inputs):
                dest.write_text("created while waiting")
                return True

            runner = Runner(Path(tmp), None, confirm=approve)
            with self.assertRaisesRegex(RunnerError, "FILE_ALREADY_EXISTS"):
                runner.run(step, {"text": [str(dest)]})
            self.assertEqual(dest.read_text(), "created while waiting")

    def test_local_copy_via_assistant_preserves_results_but_not_paths(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        app = Local(home / "local")
        self.addCleanup(app.db.engine.dispose)
        step, _, flow, bot = examples()
        flow["nodes"] = flow["nodes"][:1]
        flow["outputs"]["result"]["node"] = "trim"
        step["code"] = (
            "from pathlib import Path\n"
            "def execute(inputs, context):\n"
            "    target = Path(inputs['target'])\n"
            "    target.write_bytes(Path(inputs['text']).read_bytes())\n"
            "    return {'result': str(target)}"
        )
        for obj in [step, flow, bot]:
            fields = obj["input_schema"]["properties"]
            fields["text"].update(format="file", accept=[".csv"])
            fields["target"] = dict(
                type="string", format="save-file", description="导出", accept="*.csv"
            )
            obj["input_schema"]["required"].append("target")
            obj["output_schema"]["properties"]["result"].update(
                format="file", accept=["csv"]
            )
            if obj["kind"] != "step":
                obj["nodes"][0]["bindings"]["target"] = dict(
                    source="input", path="/target"
                )
            app.action(dict(action="save", spec=obj))

        src, dst = home / "private-in.CSV", home / "private-out.csv"
        src.write_bytes(b"private-contents")
        events = []
        ref = dict(uuid=bot["uuid"], version=bot["version"])
        request = dict(action="run", confirmed=True, _on_event=events.append, **ref)
        with self.assertRaisesRegex(RunnerError, "INPUT_VALIDATION_ERROR"):
            app.action(dict(request, inputs={"text": str(src), "target": "bad.txt"}))
        self.assertEqual(
            app.action(dict(request, inputs={"text": str(src), "target": str(dst)})),
            {"result": str(dst)},
        )
        self.assertEqual(dst.read_bytes(), src.read_bytes())
        for collision in (dst, src):
            with self.assertRaisesRegex(RunnerError, "FILE_ALREADY_EXISTS"):
                app.action(dict(request, inputs={"text": str(src), "target": str(collision)}))
            self.assertEqual(collision.read_bytes(), b"private-contents")
        self.assertTrue(any(e.get("outputs") == {"result": "••••"} for e in events))
        report = json.dumps(
            [
                events,
                app.action(dict(action="export", **ref)),
                app.action(dict(action="llmCandidates", kind="step")),
                app.action(dict(action="history", **ref)),
            ]
        )
        for log in (app.db.home / "logs").glob("*.jsonl"):
            report += log.read_text("utf-8")
        for private in (src.name, dst.name, "private-contents"):
            self.assertNotIn(private, report)
