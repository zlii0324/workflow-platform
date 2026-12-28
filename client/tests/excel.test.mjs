import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {excelStep} from '../src/excel.ts'

test('Excel 模板明确首表范围、输入输出文件和非覆盖性执行策略',()=>{
  assert.equal(excelStep.kind,'step')
  assert.equal(excelStep.confirm_required,true)
  assert.equal(excelStep.max_retries,0)
  assert.deepEqual(excelStep.capabilities,['file_read','file_write'])
  assert.deepEqual(excelStep.dependencies,[{name:'openpyxl',version:'3.1.5'}])
  const {input_schema:input,output_schema:output}=excelStep
  assert.deepEqual(input.required,['source','destination'])
  assert.deepEqual(output.required,Object.keys(output.properties))
  for(const [field,format] of [[input.properties.source,'file'],[input.properties.destination,'save-file'],[output.properties.result,'file']]){
    assert.equal(field.format,format)
    assert.deepEqual(field.accept,['.xlsx'])
    assert.equal(field.minLength,1)
  }
})

// Read the approved wheels directly. No pip, network or system installation.
test('合成工作簿清洗、公式文本、拒绝覆盖与失败清理',{
  skip:process.env.WF_WHEELHOUSE?false:'设置 WF_WHEELHOUSE 指向含 openpyxl 和 et_xmlfile 的离线目录后运行'
},()=>{
  const source=String.raw`
import datetime, json, os, sys, tempfile, zipfile
from pathlib import Path
from unittest.mock import patch

wheels = Path(os.environ["WF_WHEELHOUSE"])
for pattern in ("openpyxl-3.1.5-*.whl", "et_xmlfile-*.whl"):
    sys.path.insert(0, str(next(wheels.glob(pattern))))
from openpyxl import Workbook, load_workbook

ns = {}
exec(json.load(sys.stdin)["code"], ns)
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder).resolve()
    source = root / "合成.xlsx"
    target = root / "cleaned.xlsx"
    book = Workbook()
    first = book.active
    first.title = "首张表"
    first.append(["  文本  ", "布尔值", "数值", "日期"])
    first.append([None, "   "])
    first.append(["  甲  乙  ", False, 0, datetime.date(2025, 1, 2)])
    first.append(["=C3+1", "  =SUM(C3:C3)", "+1", "@name"])
    first.append(["跳转"])
    first["A5"].hyperlink = "https://example.invalid/"
    book.create_sheet("不应保留").append(["第二张表"])
    book.save(source)
    book.close()
    original = source.read_bytes()

    def run(path):
        return ns["execute"]({"source": str(source), "destination": str(path)}, {})
    def refused(path,exc):
        try:
            run(path)
        except exc:
            return
        raise AssertionError("没有拒绝无效操作")
    refused(source, FileExistsError)
    refused(root/"wrong.csv", ValueError)
    result = run(target)
    assert result == dict(result=str(target), rows_written=4, rows_removed=1, cells_trimmed=4, formulas_as_text=1), result
    output = load_workbook(target, data_only=False)
    assert output.sheetnames == ["首张表"]
    sheet = output.active
    assert sheet["A1"].value == "文本"
    assert sheet["A2"].value == "甲  乙"
    assert sheet["B2"].value is False and sheet["C2"].value == 0
    assert sheet["D2"].value.date() == datetime.date(2025, 1, 2)
    assert [c.value for c in sheet[3]] == ["=C3+1", "=SUM(C3:C3)", "+1", "@name"]
    assert all(c.data_type == "s" for c in sheet[3])
    assert sheet["A4"].hyperlink is None
    output.close()
    with zipfile.ZipFile(target) as z:
        assert not any("externalLinks" in n or "vbaProject" in n for n in z.namelist())
        assert b"<f>" not in z.read("xl/worksheets/sheet1.xml")
    data = target.read_bytes()
    refused(target, FileExistsError)
    assert target.read_bytes() == data

    # A failure after writing the staged workbook cannot publish a partial file.
    real_save = Workbook.save
    def broken_save(book, path):
        real_save(book, path)
        raise OSError("synthetic failure")
    with patch.object(Workbook, "save", broken_save):
        refused(root/"partial.xlsx", OSError)
    assert set(root.iterdir()) == {source, target}
    def competing_save(book, path):
        real_save(book, path)
        (root/"race.xlsx").write_bytes(b"other process")
    with patch.object(Workbook, "save", competing_save):
        refused(root/"race.xlsx", FileExistsError)
    assert (root/"race.xlsx").read_bytes() == b"other process"
    assert source.read_bytes() == original
    assert set(root.iterdir()) == {source, target, root/"race.xlsx"}
`
  const r=spawnSync(process.env.WF_PYTHON||'python3.13',['-I','-S','-B','-X','utf8','-c',source],{
    input:JSON.stringify(excelStep),encoding:'utf8',timeout:30000,
  })
  assert.equal(r.status,0,r.error?.message||r.stderr)
})
