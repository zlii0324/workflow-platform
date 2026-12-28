// The editor supplies a fresh UUID and version when a user starts a draft.
export const excelStep = {
  kind:'step' as const,
  name:'清理 Excel 首张工作表',
  description:'读取首张工作表，去除文本首尾空白并跳过空行，另存为新的 .xlsx。公式按纯文本保留，不计算。仅复制数据，不保留格式、其他工作表、宏或外链。',
  scenarios:['整理导出的 Excel 明细表，保留列顺序、数值和日期，并统计清理结果。'],
  category:'办公自动化',
  tags:['Excel','清理空行','文本整理'],
  dependencies:[{name:'openpyxl',version:'3.1.5'}],
  capabilities:['file_read','file_write'],
  platforms:['windows','macos'],
  timeout_seconds:180,
  confirm_required:true,
  idempotent:false,
  max_retries:0,
  input_schema:{
    type:'object' as const,
    properties:{
      source:{type:'string',title:'源工作簿',format:'file',accept:['.xlsx'],minLength:1,
        description:'选择已有的 .xlsx 工作簿，仅读取第一张工作表。'},
      destination:{type:'string',title:'另存为',format:'save-file',accept:['.xlsx'],minLength:1,
        description:'选择已有目录下的新 .xlsx 文件路径，不覆盖原件或任何已存在的文件。'}
    },
    required:['source','destination'],
    additionalProperties:false
  },
  output_schema:{
    type:'object' as const,
    properties:{
      result:{type:'string',format:'file',accept:['.xlsx'],minLength:1,description:'新工作簿的绝对路径。'},
      rows_written:{type:'integer',minimum:0,description:'写入的非空行数，含非空表头。'},
      rows_removed:{type:'integer',minimum:0,description:'去除空白后整行为空而跳过的行数。'},
      cells_trimmed:{type:'integer',minimum:0,description:'去除了首尾空白的文本单元格数，含仅含空白的单元格。'},
      formulas_as_text:{type:'integer',minimum:0,description:'转为纯文本的公式单元格数。无法读取表达式的特殊公式会显示占位文字。'}
    },
    required:['result','rows_written','rows_removed','cells_trimmed','formulas_as_text'],
    additionalProperties:false
  },
  code:`import os
from pathlib import Path
from tempfile import TemporaryDirectory
from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell


def execute(inputs, context):
    source = Path(inputs["source"]).expanduser()
    target = Path(inputs["destination"]).expanduser()
    if not all(p.is_absolute() and p.suffix.lower() == ".xlsx" for p in (source, target)):
        raise ValueError("请选择 .xlsx 文件的绝对路径")
    if not source.is_file() or not target.parent.is_dir():
        raise FileNotFoundError("源工作簿或目标目录不存在")
    if target.exists() or target.is_symlink():
        raise FileExistsError("目标文件已存在")

    written = removed = trimmed = formulas = 0
    # 新建工作簿，只复制首张工作表的值，不复制样式、宏或外部关系。
    original = load_workbook(source, read_only=True, data_only=False, keep_vba=False, keep_links=False)
    output = Workbook(write_only=True)
    try:
        sheet = original.worksheets[0]
        sheet.reset_dimensions()
        cleaned = output.create_sheet(title=sheet.title)
        for row in sheet.iter_rows():
            values = []
            for cell in row:
                value = cell.value
                if cell.data_type == "f":
                    formulas += 1
                    if not isinstance(value, str):
                        value = getattr(value, "text", None) or "[特殊公式]"
                if isinstance(value, str):
                    text = value.strip()
                    trimmed += int(text != value)
                    if text:
                        # 先赋值再强制为字符串，防止以等号开头的文本被识别为公式。
                        value = WriteOnlyCell(cleaned, value=text)
                        value.data_type = "s"
                    else:
                        value = None
                values.append(value)
            if any(v is not None for v in values):
                cleaned.append(values)
                written += 1
            else:
                removed += 1
        # 同目录生成完整文件，最后一步排他发布，拒绝覆盖并发创建的目标。
        with TemporaryDirectory(prefix=".workflow-", dir=target.parent) as staging:
            ready = Path(staging) / "cleaned.xlsx"
            output.save(ready)
            if os.name == "nt":
                os.rename(ready, target)
            else:
                os.link(ready, target)
    finally:
        original.close()
        output.close()
    return {
        "result": str(target),
        "rows_written": written,
        "rows_removed": removed,
        "cells_trimmed": trimmed,
        "formulas_as_text": formulas,
    }
`
}
