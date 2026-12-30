import tempfile
import unittest

from sqlalchemy import select

from client.demos.title import examples
from client.engine.cli import Local
from shared.protocol import validate


class ContractTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.local = Local(tmp.name)
        self.addCleanup(self.local.db.engine.dispose)
        self.a, self.b, self.w, self.root = examples()

    def test_bad_inputs(self):
        for mutation in [
            dict(name=self.a["description"]),
            dict(scenarios=["  "]),
            dict(input_schema={"type": "object"}),
            dict(
                output_schema={
                    "type": "object",
                    "properties": {"x": {"type": "integer"}},
                }
            ),
            dict(
                input_schema={
                    "type": "object",
                    "description": "无输入",
                    "$ref": "https://example.invalid/schema",
                }
            ),
            dict(dependencies=[dict(name="tool", version="2.0\nother")]),
            dict(code="print(42)"),
            dict(max_retries=2),
            dict(origin="local"),
        ]:
            with self.subTest(fields=list(mutation)), self.assertRaises(ValueError):
                validate(dict(self.a, **mutation), None)

    def test_repeated_step_confirmations(self):
        self.a["confirm_required"] = True
        for node in self.w["nodes"]:
            node["uuid"] = self.a["uuid"]
        for obj in [self.a, self.w, self.root]:
            self.local.action(dict(action="save", spec=obj))
        req = {k: self.root[k] for k in ("uuid", "version")}
        req.update(action="run", inputs={"text": "  check   one "}, confirmed=True)
        answers = iter([True, False])
        with self.assertRaisesRegex(RuntimeError, "USER_CANCELLED"):
            self.local.action(req, lambda spec: next(answers))
        with self.local.db.session() as s:
            consent = self.local.db.tables["t_run_consent"]
            self.assertCountEqual(
                list(s.scalars(select(consent.decision))), ["accepted", "declined"]
            )
        self.assertEqual(
            self.local.action(req, lambda spec: True), {"result": "check one"}
        )

    def test_new_revision_advances_compatible_local_assistant(self):
        self.local.action({"action": "seed"})
        updated = dict(
            self.a,
            version="1.0.1",
            code='def execute(inputs, context):\n    return {"result": "new"}',
        )
        self.local.action(dict(action="save", spec=updated))
        rows = self.local.action({"action": "list"})
        self.assertEqual(len(rows), 4)
        assistant = next(row for row in rows if row["kind"] == "assistant")
        self.assertEqual(assistant["version"], "1.0.1")
        for old in (self.a, self.w, self.root):
            with self.assertRaises(KeyError):
                self.local.action(dict(action="get", uuid=old["uuid"], version=old["version"]))
        for spec, expected in [(updated, "new"), (assistant, "NEW")]:
            result = self.local.action(
                dict(
                    action="run",
                    uuid=spec["uuid"],
                    version=spec["version"],
                    confirmed=True,
                    inputs={"text": "old    Text"},
                )
            )
            self.assertEqual(result["result"], expected)
        self.assertTrue(
            all(x["origin"] == "local" for x in self.local.action({"action": "list"}))
        )

    def test_invalid_mapping_and_cycle(self):
        self.local.action({"action": "seed"})
        self.w["nodes"][1]["bindings"]["text"]["path"] = "/missing"
        self.w["version"] = "2.0.0"
        with self.assertRaisesRegex(ValueError, "来源字段不存在"):
            self.local.action(dict(action="save", spec=self.w))
        self.w["nodes"][1]["depends_on"] = ["upper"]
        with self.assertRaisesRegex(ValueError, "拓扑"):
            self.local.action(dict(action="save", spec=self.w))
