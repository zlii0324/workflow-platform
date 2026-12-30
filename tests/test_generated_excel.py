"""Optional offline integration of model recovery, graph compilation and Excel I/O."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from client.demos.title import examples
from client.engine.cli import Local

ROOT = Path(__file__).resolve().parents[1]
WHEELS = Path(os.environ.get("WF_WHEELHOUSE") or ".").resolve()
NODE = shutil.which("node")

# Use the real prompt, response parser, anonymous bindings and graph compiler.
# The mock gateway first asks the redundant A/B question, then supplies three
# reviewable definitions. Python validates the compiled graph before any save.
COMPOSE = r"""
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {compose} from './client/llm.cjs'
import {compileGraph} from './client/src/graph.ts'
const {candidates, proposal} = JSON.parse(readFileSync(0, 'utf8'))
let calls = 0
globalThis.fetch = async (_, options) => {
  const user = JSON.parse(JSON.parse(options.body).messages[1].content)
  assert.equal(user.candidates.length, 1)
  assert(!options.body.includes(candidates[0].uuid))
  const content = ++calls === 1 ? {question:'缺少 Excel 读写，请选择 A/B。'} : proposal
  return Response.json({choices:[{message:{content:JSON.stringify(content)}}]})
}
const read = async req => {
  if (req.action === 'llmCandidates') return candidates
  assert.equal(req.action, 'validate')
  return {valid:true}
}
const run = (action, extra) => compose({
  action, kind:'workflow', turns:['输入 Excel，首列转大写，写回 Excel'], ...extra
}, read, () => true, {WF_LLM_BASE_URL:'http://127.0.0.1:1'})
const {digest} = await run('llmPreview')
const {value, generatedSteps, retried} = await run('llmGenerate', {digest, consent:true, allowRetry:true})
assert.equal(retried, true)
assert.equal(calls, 2)
assert.equal(generatedSteps.length, 3)
const parts = value.nodes.map(n => generatedSteps.find(s => s.uuid === n.uuid))
const graph = compileGraph('workflow', value.nodes, parts)
const spec = {...value, ...graph, kind:'workflow', version:'1.0.0', uuid:randomUUID()}
process.stdout.write(JSON.stringify({spec, generatedSteps}))
"""


def proposal():
    def schema(fields):
        return dict(type="object", properties=fields, required=list(fields), additionalProperties=False)

    def step(name, inputs, outputs, code, capabilities):
        return dict(
            name=name,
            description="报表处理环节，" + name,
            scenarios=["整理报表"],
            input_schema=schema(inputs),
            output_schema=schema(outputs),
            code=code,
            capabilities=capabilities,
            dependencies=[dict(name="openpyxl", version="3.1.5")] if capabilities else [],
        )

    source = dict(type="string", description="工作簿", format="file", accept=[".xlsx"])
    destination = dict(source, format="save-file", description="另存为")
    rows = dict(
        type="array",
        description="表格内容",
        items=dict(type="array", description="行", items=dict(type="string", description="文本")),
    )
    read = step(
        "读取工作簿", dict(source=source), dict(rows=rows),
        """from openpyxl import load_workbook
def execute(inputs, context):
    book = load_workbook(inputs["source"], read_only=True, data_only=True)
    try:
        return {"rows": [list(row) for row in book.active.values]}
    finally:
        book.close()""",
        ["file_read"],
    )
    upper = step(
        "首列转大写", dict(rows=rows), dict(rows=rows),
        """def execute(inputs, context):
    return {"rows": [[row[0].upper(), *row[1:]] for row in inputs["rows"]]}""",
        [],
    )
    write = step(
        "写回新工作簿", dict(rows=rows, destination=destination), dict(result=source),
        """from openpyxl import Workbook
def execute(inputs, context):
    book = Workbook()
    for row in inputs["rows"]:
        book.active.append(row)
    with open(inputs["destination"], "xb") as out:
        book.save(out)
    return {"result": inputs["destination"]}""",
        ["file_write"],
    )
    return dict(
        name="规范首列", description="将首列文本转为大写并另存为工作簿。", scenarios=["处理报表"],
        nodes=[
            dict(step=read),
            dict(step=upper, bindings=dict(i1=dict(node=1, field="o1"))),
            dict(step=write, bindings=dict(i1=dict(node=2, field="o1"))),
        ],
    )


@unittest.skipUnless(NODE and os.environ.get("WF_WHEELHOUSE"), "需 Node 和离线 WF_WHEELHOUSE")
class GeneratedExcelTests(unittest.TestCase):
    def test_missing_excel_steps_and_uppercase_roundtrip(self):
        wheels = []
        for pattern in ("openpyxl-3.1.5-*.whl", "et_xmlfile-*.whl"):
            wheel = next(WHEELS.glob(pattern), None)
            if not wheel:
                self.skipTest("离线目录缺少 " + pattern)
            wheels.append(str(wheel))
        with patch.object(sys, "path", wheels + sys.path):
            from openpyxl import Workbook, load_workbook

            with tempfile.TemporaryDirectory() as tmp, patch.dict(
                os.environ, WF_WHEELHOUSE=str(WHEELS), WF_PIP_INDEX_URL="",
                WF_PACKAGE_INDEX="", WF_PACKAGE_LOCK="", PYTHON_DOTENV_DISABLED="1",
            ):
                root = Path(tmp).resolve()
                app = Local(root / "workspace")
                try:
                    self.roundtrip(app, root, Workbook, load_workbook)
                finally:
                    app.db.engine.dispose()

    def roundtrip(self, app, root, workbook, load_workbook):
        original = dict(examples()[1], name="字符串转大写")
        app.action(dict(action="save", spec=original))
        candidates = app.action(dict(action="llmCandidates", kind="step"))
        self.assertEqual([c["name"] for c in candidates], ["字符串转大写"])
        result = subprocess.run(
            [NODE, "--experimental-strip-types", "--input-type=module", "-e", COMPOSE],
            input=json.dumps(dict(candidates=candidates, proposal=proposal())),
            cwd=ROOT, capture_output=True, encoding="utf-8", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        app.action(dict(action="validate", **payload))
        self.assertEqual(len(app.action(dict(action="list"))), 1)
        saved = app.action(dict(action="save", generated=True, **payload))
        if sys.platform == "linux":
            # The model adapter targets Windows/macOS. These synthetic openpyxl
            # examples use only portable APIs. Save portable local revisions and
            # verify candidate filtering and the generated workflow's new links.
            self.assertEqual(app.action(dict(action="llmCandidates", kind="step")), candidates)
            for step in payload["generatedSteps"]:
                self.assertEqual(set(step["platforms"]), {"windows", "macos"})
                portable = dict(step, version="1.0.1")
                del portable["platforms"]
                app.action(dict(action="save", spec=portable))
            rows = app.action(dict(action="list"))
            self.assertEqual(len(rows), 5)
            saved, = [r for r in rows if r["uuid"] == saved["uuid"]]
            graph = app.action(dict(action="get", uuid=saved["uuid"], version=saved["version"]))
            self.assertEqual([n["version"] for n in graph["nodes"]], ["1.0.1"] * 3)
        self.assertEqual(len(app.action(dict(action="llmCandidates", kind="step"))), 4)
        source, output = root / "source.xlsx", root / "output.xlsx"
        book = workbook()
        book.active.append(["abc", "unchanged"])
        book.active.append(["Hi工作", "def"])
        book.save(source)
        book.close()
        before = source.read_bytes()
        confirmed = []

        def confirm(step):
            confirmed.append(step["name"])
            return step["confirm_required"] is True

        value = app.action(dict(
            action="run", uuid=saved["uuid"], version=saved["version"], confirmed=True,
            inputs=dict(source=str(source), destination=str(output)),
        ), confirm=confirm)
        self.assertEqual(confirmed, ["读取工作簿", "首列转大写", "写回新工作簿"])
        self.assertEqual(value, {"result": str(output)})
        result_book = load_workbook(output)
        try:
            self.assertEqual(list(result_book.active.values), [("ABC", "unchanged"), ("HI工作", "def")])
        finally:
            result_book.close()
        self.assertEqual(source.read_bytes(), before)
