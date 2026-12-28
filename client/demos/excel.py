"""Two self-contained Excel steps. Only the user chooses paths at run time."""

EXPECTED = {
    "order_count": 5,
    "product_count": 3,
    "total_quantity": 16,
    "total_amount": 76.0,
}

# Each step carries its own implementation when exported or shared.
_COMMON = """import os
from pathlib import Path
from tempfile import TemporaryDirectory
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill


def output_path(value):
    path = Path(value).expanduser()
    if not path.is_absolute() or path.suffix.lower() != ".xlsx":
        raise ValueError("请选择 .xlsx 文件的绝对路径")
    if not path.parent.is_dir():
        raise FileNotFoundError("保存目录不存在")
    if path.exists() or path.is_symlink():
        raise FileExistsError("请另选未使用的文件名")
    return path


def write_report(target, title, header, rows, totals=None):
    book = Workbook()
    try:
        sheet = book.active
        sheet.title = title
        sheet.freeze_panes = "A2"
        for column, width in (("A", 28), ("B", 16), ("C", 20)):
            sheet.column_dimensions[column].width = width
        sheet.append(header)
        for cell in sheet[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="165E51")
        for row_no, (product, quantity, amount) in enumerate(rows, 2):
            sheet.append([product, quantity, amount])
            # 即使产品名以等号开头，也只按纯文本写入。
            sheet.cell(row_no, 1).data_type = "s"
        if totals is not None:
            sheet.append(["合计", *totals])
            for cell in sheet[sheet.max_row]:
                cell.font = Font(bold=True)
                cell.fill = PatternFill("solid", fgColor="E0F0EA")
        for cell in sheet["C"][1:]:
            cell.number_format = '#,##0.00'
        # 同一目录中先写完工作簿。并发创建同名目标时也拒绝覆盖。
        with TemporaryDirectory(prefix=".workflow-", dir=target.parent) as staging:
            ready = Path(staging) / "orders.xlsx"
            book.save(ready)
            if os.name == "nt":
                os.rename(ready, target)
            else:
                os.link(ready, target)
    finally:
        book.close()


"""

_SAMPLE = """def execute(inputs, context):
    target = output_path(inputs["destination"])
    rows = [
        ("记事本", 2, 25.00),
        ("签字笔", 4, 10.00),
        ("文件夹", 3, 13.50),
        ("记事本", 1, 12.50),
        ("签字笔", 6, 15.00),
    ]
    write_report(target, "订单明细", ("产品", "数量", "金额"), rows)
    return {"result": str(target), "order_count": len(rows)}
"""

_SUMMARY = """from decimal import Decimal
from openpyxl import load_workbook


def execute(inputs, context):
    target = output_path(inputs["destination"])
    source = Path(inputs["source"]).expanduser()
    if not source.is_absolute() or source.suffix.lower() != ".xlsx":
        raise ValueError("请选择 .xlsx 工作簿的绝对路径")
    if not source.is_file():
        raise FileNotFoundError("源工作簿不存在")

    groups = {}
    orders = quantity_total = cents_total = 0
    book = load_workbook(source, read_only=True, data_only=False, keep_vba=False, keep_links=False)
    try:
        sheet = book.worksheets[0]
        sheet.reset_dimensions()
        records = sheet.iter_rows(max_col=3)
        first = next(records, ())
        if [str(cell.value).strip() for cell in first] != ["产品", "数量", "金额"]:
            raise ValueError("首张表的前三列应为产品、数量、金额")
        for row_no, cells in enumerate(records, 2):
            if any(cell.data_type in ("f", "e") for cell in cells):
                raise ValueError(f"第 {row_no} 行含公式或错误值")
            product, quantity, amount = (cell.value for cell in cells)
            if all(v is None or str(v).strip() == "" for v in (product, quantity, amount)):
                continue
            if not isinstance(product, str) or not product.strip():
                raise ValueError(f"第 {row_no} 行缺少产品名称")
            if type(quantity) is not int or quantity <= 0:
                raise ValueError(f"第 {row_no} 行数量应为正整数")
            if type(amount) not in (int, float) or amount < 0:
                raise ValueError(f"第 {row_no} 行金额应为非负数")
            # 金额是本行总额，按分累加，不再乘数量。
            cents = Decimal(str(amount)) * 100
            if not cents.is_finite() or cents != int(cents):
                raise ValueError(f"第 {row_no} 行金额最多两位小数")
            item = groups.setdefault(product.strip(), [0, 0])
            item[0] += quantity
            item[1] += int(cents)
            orders += 1
            quantity_total += quantity
            cents_total += int(cents)
    finally:
        book.close()

    if not groups:
        raise ValueError("工作簿中没有订单")
    if max(quantity_total, cents_total) >= 10**15:
        raise ValueError("汇总值超过 Excel 的 15 位有效数字范围")
    rows = [(name, qty, cents / 100) for name, (qty, cents) in groups.items()]
    write_report(target, "产品汇总", ("产品", "数量合计", "金额合计"), rows,
                 (quantity_total, cents_total / 100))
    return {
        "result": str(target),
        "order_count": orders,
        "product_count": len(groups),
        "total_quantity": quantity_total,
        "total_amount": cents_total / 100,
    }
"""


def _file(mode, title, description):
    return dict(
        type="string",
        format=mode,
        title=title,
        description=description,
        accept=[".xlsx"],
        minLength=1,
    )


def _schema(fields):
    return dict(
        type="object",
        properties=fields,
        required=list(fields),
        additionalProperties=False,
    )


def _step(uuid, name, description, scenario, code, *, summary=False):
    inputs = {}
    if summary:
        inputs["source"] = _file(
            "file", "订单明细", "选择首张表为订单明细的 .xlsx 工作簿。"
        )
    inputs["destination"] = _file(
        "save-file", "另存为", "选择尚不存在的新 .xlsx 文件。"
    )
    outputs = {
        "result": _file("file", "输出文件", "生成的 .xlsx 文件绝对路径。"),
        "order_count": dict(
            type="integer", minimum=1, description="订单明细行数，不含表头和空行。"
        ),
    }
    if summary:
        outputs.update(
            product_count=dict(
                type="integer", minimum=1, description="不同产品的数量。"
            ),
            total_quantity=dict(
                type="integer", minimum=1, description="所有订单的总件数。"
            ),
            total_amount=dict(
                type="number", minimum=0, description="所有订单的总金额，单位为元。"
            ),
        )
    return dict(
        uuid=uuid,
        version="1.0.0",
        kind="step",
        name=name,
        description=description,
        scenarios=[scenario],
        category="办公自动化",
        tags=["Excel", "订单", "示例"],
        platforms=["windows", "macos"],
        confirm_required=True,
        capabilities=["file_read", "file_write"] if summary else ["file_write"],
        dependencies=[{"name": "openpyxl", "version": "3.1.5"}],
        timeout_seconds=180,
        max_retries=0,
        idempotent=False,
        input_schema=_schema(inputs),
        output_schema=_schema(outputs),
        code=_COMMON + code,
    )


def examples():
    return [
        _step(
            "c5826265-afb0-41cc-a963-24a89939aa01",
            "生成 Excel 订单样表",
            "生成一份包含 5 条模拟订单的工作簿，供 Excel 订单汇总步骤试用。",
            "选择一个新文件名保存样表。首行是产品、数量、金额，金额为每行的总额（元）。"
            "运行「Excel 订单汇总」时将样表选为源文件。",
            _SAMPLE,
        ),
        _step(
            "c5826265-afb0-41cc-a963-24a89939aa02",
            "Excel 订单汇总",
            "读取首张工作表，按产品汇总数量和金额，按首次出现的顺序写入新工作簿并附总计。",
            "选择「生成 Excel 订单样表」的结果或自备工作簿，再另选新文件名。首行前三列依次为"
            "产品、数量、金额。产品为文本，数量为正整数，金额为非负行总额（元，最多两位小数）。"
            "跳过空行，不接受公式或错误值。",
            _SUMMARY,
            summary=True,
        ),
    ]
