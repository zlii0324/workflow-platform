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

    def test_conditions_require_direct_assistant_edges_and_typed_public_fields(self):
        source = self.root["nodes"][0]
        child = dict(source, id="analysis", depends_on=["normalize"])
        self.root["nodes"].append(child)
        field = dict(type="object", description="状态", properties={
            "code": dict(type="string", description="状态码"),
            "secret": dict(type="string", description="密钥", writeOnly=True),
        })
        self.w["output_schema"]["properties"]["state"] = field
        resolve = lambda u, v: self.w
        rule = dict(op="eq", path="/state/code", value="ready")
        child["conditions"] = {"normalize": rule}
        validate(self.root, resolve)
        for bad in [
            {"analysis": rule}, {"missing": rule}, [], None,
            {"normalize": dict(rule, value=False)}, {"normalize": dict(rule, path="/missing")},
            {"normalize": dict(rule, path="/state/secret")}, {"normalize": dict(op="unknown")},
            {"normalize": dict(rule, op="empty")}, {"normalize": dict(rule, eval="")},
            {"normalize": dict(op="always", path="/state")}, {"normalize": dict(op="ne")},
        ]:
            child["conditions"] = bad
            with self.subTest(conditions=bad), self.assertRaises(ValueError):
                validate(self.root, resolve)
        self.w["nodes"][1]["conditions"] = {"trim": dict(op="empty")}
        with self.assertRaisesRegex(ValueError, "助手"):
            validate(self.w, lambda u, v: self.a)

    def test_regex_requires_public_text_and_valid_re2(self):
        source = self.root["nodes"][0]
        child = dict(source, id="analysis", depends_on=["normalize"])
        self.root["nodes"].append(child)
        props = self.w["output_schema"]["properties"]
        props.update(
            state=dict(type="object", description="来信", properties={
                "subject": dict(type="string", description="主题"),
            }),
            count=dict(type="integer", description="数量"),
            file=dict(type="string", format="file", description="文件"),
            secret=dict(type="string", writeOnly=True, description="密钥"),
        )
        resolve = lambda u, v: self.w
        rule = dict(op="regex", path="/state/subject", value=r"订单\s*#\d+")
        child["conditions"] = {"normalize": rule}
        validate(self.root, resolve)
        for bad in [
            dict(op="regex", value="a"), dict(op="regex", path="/result"),
            *(dict(rule, path="/" + name) for name in ("missing", "count", "state", "file", "secret")),
            *(dict(rule, value=value) for value in (None, [], False, "", "测" * 1025, "[", r"(a)\1", "(?=abc)")),
        ]:
            with self.subTest(rule=bad), self.assertRaises(ValueError):
                child["conditions"] = {"normalize": bad}
                validate(self.root, resolve)
        child["conditions"] = {"normalize": rule}
        props["state"]["x-sensitive"] = True
        with self.assertRaisesRegex(ValueError, "敏感"):
            validate(self.root, resolve)

    def test_only_repeating_workflows_and_their_followers_can_end_a_round(self):
        poll = self.root["nodes"][0]
        follow = dict(poll, id="follow", depends_on=["normalize"], end_round=dict(op="empty"))
        self.root["nodes"].append(follow)
        with self.assertRaisesRegex(ValueError, "助手循环"):
            validate(self.root, lambda u, v: self.w)
        poll["loop"] = dict(count=0, interval_seconds=10)
        validate(self.root, lambda u, v: self.w)
        follow["end_round"] = dict(op="eq", path="/missing", value=1)
        with self.assertRaisesRegex(ValueError, "不存在"):
            validate(self.root, lambda u, v: self.w)

    def test_exit_requires_a_conditional_rule_in_a_continuous_scope(self):
        poll = self.root["nodes"][0]
        follow = dict(poll, id="follow", depends_on=["normalize"], exit_loop=dict(op="empty"))
        self.root["nodes"].append(follow)
        resolve = lambda u, v: self.w
        for count in (None, 1, 2):
            if count:
                poll["loop"] = dict(count=count, interval_seconds=10)
            with self.subTest(count=count), self.assertRaisesRegex(ValueError, "持续循环"):
                validate(self.root, resolve)
        poll["loop"]["count"] = 0
        poll["end_round"] = dict(op="always")
        poll["exit_loop"] = dict(op="empty")
        self.w["output_schema"]["properties"]["secret"] = dict(
            type="string", description="私有值", writeOnly=True,
        )
        for rule in (
            dict(op="empty"), dict(op="not_empty", path="/secret"),
            dict(op="eq", path="/result", value="done"), dict(op="ne", path="/result", value=""),
        ):
            follow["exit_loop"] = rule
            validate(self.root, resolve)
        for rule in (
            None, {}, dict(op="always"), dict(op="empty", path="/missing"),
            dict(op="eq", path="/result", value=1), dict(op="ne", path="/secret", value=""),
            dict(op="not_empty", value=True), dict(op="eq", path="/result"),
        ):
            follow["exit_loop"] = rule
            with self.subTest(rule=rule), self.assertRaises(ValueError):
                validate(self.root, resolve)
        follow.update(depends_on=[], exit_loop=dict(op="empty"))
        with self.assertRaisesRegex(ValueError, "持续循环"):
            validate(self.root, resolve)
        self.w["nodes"][0]["exit_loop"] = dict(op="empty")
        with self.assertRaisesRegex(ValueError, "助手"):
            validate(self.w, lambda u, v: self.a)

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
