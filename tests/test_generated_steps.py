"""AI can compose against unsaved steps without publishing or executing them."""

import tempfile
import unittest

from client.demos.title import EXPECTED, INPUTS, examples
from client.engine.cli import Local
from shared.database import uid
from shared.protocol import safe_schema, validate


class ScriptAliasTests(unittest.TestCase):
    def test_only_named_nested_input_properties_can_have_aliases(self):
        alias = {"x-wf-alias": "wf_key_12"}
        field = dict(type="string", description="列值", **alias)
        row = dict(type="object", description="行", properties={"title": field})
        rows = dict(type="array", description="多行", items=row)
        schema = dict(type="object", properties={"first": row, "rows": rows})
        safe_schema(schema)  # Independent objects can reuse an alias.
        with self.assertRaisesRegex(ValueError, "x-wf-alias"):
            safe_schema(schema, output=True)
        for invalid in (
            dict(schema, **alias),
            dict(schema, properties={"title": field}),
            dict(schema, properties={"rows": dict(rows, items=dict(row, **alias))}),
        ):
            with self.assertRaisesRegex(ValueError, "x-wf-alias"):
                safe_schema(invalid)

    def test_alias_format_and_sibling_collisions(self):
        field = dict(type="string", description="列值")

        def check(props):
            row = dict(type="object", description="行", properties=props)
            safe_schema(dict(type="object", properties={"row": row}))

        for alias in (None, [], 1, "wf_key_0", "wf_key_01", "wf_key_2\n", "other"):
            with self.subTest(alias=alias), self.assertRaisesRegex(
                ValueError, "x-wf-alias"
            ):
                check({"title": {**field, "x-wf-alias": alias}})
        named = {**field, "x-wf-alias": "wf_key_1"}
        for props in ({"a": named, "b": named}, {"wf_key_1": field, "b": named}):
            with self.assertRaisesRegex(ValueError, "字段名重复"):
                check(props)


class GeneratedStepsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = Local(tmp.name)
        self.addCleanup(self.app.db.engine.dispose)
        a, b, self.flow, _ = examples()
        self.steps = [dict(s, confirm_required=True) for s in (a, b)]
        self.payload = dict(spec=self.flow, generatedSteps=self.steps)

    def test_planning_checks_only_interfaces_without_saving(self):
        contract = {key: self.steps[0][key] for key in ("input_schema", "output_schema")}

        def check(contracts):
            return self.app.action(dict(action="llmContracts", contracts=contracts))

        self.assertEqual(check([contract]), {"valid": True})
        with self.assertRaisesRegex(ValueError, "第 2 个新步骤"):
            check([contract, dict(contract, output_schema={"type": "string"})])
        with self.assertRaisesRegex(ValueError, "只接受输入和输出"):
            check([dict(contract, code=self.steps[0]["code"])])
        for contracts in ([], [contract] * 13):
            with self.assertRaisesRegex(ValueError, "数量无效"):
                check(contracts)
        self.assertEqual(self.app.action(dict(action="list")), [])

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

    def test_top_level_diagnostics_use_line_and_kind_without_source(self):
        step = self.steps[0]
        for statement, kind in (
            ("PRIVATE_NAME = str('PRIVATE_VALUE')", "非字面量赋值"),
            ("PRIVATE_NAME: str = str('PRIVATE_VALUE')", "非字面量赋值"),
            ("if PRIVATE_NAME:\n    pass", "if 语句"),
            ("print('PRIVATE_VALUE')", "函数调用"),
        ):
            code = f"import os\n\n{statement}\n{step['code']}"
            with self.subTest(kind=kind), self.assertRaises(ValueError) as raised:
                validate(dict(step, code=code), None)
            message = str(raised.exception)
            self.assertIn("业务逻辑必须放在函数内", message)
            self.assertIn(f"第 3 行有顶层{kind}", message)
            self.assertIn("execute(inputs, context)", message)
            self.assertNotIn("PRIVATE", message)

        allowed = (
            "import re\nPATTERNS = ['a', 'b']\n"
            "def helper():\n    return re.compile(PATTERNS[0])\n"
            "def execute(inputs, context):\n    return {'result': helper().pattern}"
        )
        validate(dict(step, code=allowed), None)

    def test_generated_errors_count_saved_nodes_in_each_graph(self):
        self.app.action(dict(action="save", **self.payload))
        bad = dict(
            self.steps[1],
            uuid=uid(),
            name="PRIVATE_STEP",
            code="import re\npattern = re.compile('PRIVATE_VALUE')",
        )
        first, second = self.flow["nodes"]
        flow = dict(
            self.flow,
            uuid=uid(),
            name="PRIVATE_FLOW",
            nodes=[first, dict(second, uuid=bad["uuid"])],
        )
        bot = examples()[-1]
        saved = bot["nodes"][0]
        bot["nodes"].append(dict(saved, id="PRIVATE_ID", uuid=flow["uuid"]))
        for root, flows, location in (
            (flow, [], "第 2 个步骤"),
            (bot, [flow], "第 2 个流程的第 2 个步骤"),
        ):
            for action in ("validate", "save", "run"):
                req = dict(action=action, generatedSteps=[bad], generatedWorkflows=flows)
                if action == "run":
                    req.update(draft=root, uuid=root["uuid"], version=root["version"])
                else:
                    req["spec"] = root
                with self.subTest(location=location, action=action), self.assertRaises(
                    ValueError
                ) as raised:
                    self.app.action(req)
                message = str(raised.exception)
                self.assertTrue(message.startswith(location), message)
                self.assertIn("业务逻辑必须放在函数内", message)
                self.assertIn("第 2 行", message)
                self.assertNotIn("PRIVATE", message)
        self.assertEqual(len(self.app.action(dict(action="list"))), 3)

    def test_malformed_generated_step_keeps_location_and_hides_raw_values(self):
        a, b = self.steps
        malformed = "PRIVATE_" * 4
        step = dict(b, uuid=malformed)
        first, second = self.flow["nodes"]
        flow = dict(self.flow, nodes=[first, dict(second, uuid=malformed)])
        with self.assertRaisesRegex(ValueError, "^第 2 个步骤：UUID 不合法$"):
            self.app.action(dict(action="validate", spec=flow, generatedSteps=[a, step]))
        del b["input_schema"]
        with self.assertRaisesRegex(ValueError, "^第 2 个步骤：缺少字段"):
            self.app.action(dict(action="validate", **self.payload))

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
