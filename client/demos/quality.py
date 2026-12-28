"""Batch inspection with two parallel calculations and a shared decision."""

INPUTS = {"good_count": 982, "defect_count": 18, "limit_pct": 2}
EXPECTED = {
    "inspected": 1000,
    "defect_rate": "1.80%",
    "allowed_defects": 20,
    "verdict": "达标",
}


def examples():
    fields = {
        "good_count": dict(
            type="integer", minimum=0, title="良品数", description="检验合格的件数"
        ),
        "defect_count": dict(
            type="integer", minimum=0, title="次品数", description="检验不合格的件数"
        ),
        "limit_pct": dict(
            type="number",
            minimum=0,
            maximum=100,
            title="不良率上限（%）",
            description="输入 2 表示允许最多 2% 的次品",
        ),
        "inspected": dict(
            type="integer",
            minimum=0,
            title="抽检总数",
            description="良品与次品的合计件数",
        ),
        "defect_rate": dict(
            type="string",
            title="实测不良率",
            description="次品占比，展示至小数点后两位",
        ),
        "allowed_defects": dict(
            type="integer",
            minimum=0,
            title="允许次品数",
            description="不超过上限时最多允许的次品件数",
        ),
        "verdict": dict(
            type="string", title="质检结论", description="达标、超标或待抽检"
        ),
    }
    defaults = {**INPUTS, **EXPECTED}

    def schema(names, *, inputs=False):
        return dict(
            type="object",
            properties={
                key: (
                    dict(fields[key], default=defaults[key])
                    if inputs
                    else fields[key].copy()
                )
                for key in names
            },
            required=list(names),
            additionalProperties=False,
        )

    def resource(index, kind, name, description, inputs, outputs):
        return dict(
            uuid=f"ce8e508e-d49e-495d-93c9-{index:012}",
            version="1.0.0",
            kind=kind,
            name=name,
            description=description,
            category="质量管理",
            tags=["示例", "批次质检"],
            scenarios=["抽检示例采用 982 件良品、18 件次品，不良率上限为 2%。"],
            input_schema=schema(inputs, inputs=True),
            output_schema=schema(outputs),
        )

    def output(node_id, key):
        return dict(source="node", node=node_id, path="/" + key)

    def node(obj, node_id, x=132, y=48, **sources):
        return dict(
            id=node_id,
            uuid=obj["uuid"],
            version=obj["version"],
            x=x,
            y=y,
            depends_on=list(dict.fromkeys(sources.values())),
            bindings={
                key: (
                    output(sources[key], key)
                    if key in sources
                    else dict(source="input", path="/" + key)
                )
                for key in obj["input_schema"]["properties"]
            },
        )

    steps, flows = [], []

    def branch(index, name, flow_name, description, inputs, outputs, code):
        step = resource(index, "step", name, description, inputs, outputs)
        step["code"] = code.strip() + "\n"
        steps.append(step)
        flow = resource(index + 3, "workflow", flow_name, description, inputs, outputs)
        flow["nodes"] = [node(step, "calculate")]
        flow["outputs"] = {key: output("calculate", key) for key in outputs}
        flows.append(flow)
        return flow

    measured = branch(
        1,
        "统计抽检件数与不良率",
        "抽检统计",
        "合计抽检件数并计算次品占比。没有样本时不计算百分比。",
        ("good_count", "defect_count"),
        ("inspected", "defect_count", "defect_rate"),
        """
def execute(inputs, context):
    defects = inputs["defect_count"]
    total = inputs["good_count"] + defects
    rate = f"{defects / total:.2%}" if total else "无样本"
    return {"inspected": total, "defect_count": defects, "defect_rate": rate}
""",
    )
    allowance = branch(
        2,
        "计算允许次品件数",
        "质检限额换算",
        "按抽检总数和不良率上限计算允许的次品数，不足一件向下取整。",
        INPUTS,
        ("allowed_defects",),
        """
from fractions import Fraction


def execute(inputs, context):
    total = int(inputs["good_count"]) + int(inputs["defect_count"])
    # 按输入的小数精确换算，避免浮点误差把整件上限算少一件。
    limit = Fraction(str(inputs["limit_pct"]))
    return {"allowed_defects": total * limit // 100}
""",
    )
    decision = branch(
        3,
        "比较实际与允许次品数",
        "批次判定",
        "根据实际次品数判定是否超标，避免显示百分比四舍五入造成误判。",
        ("inspected", "defect_count", "defect_rate", "allowed_defects"),
        EXPECTED,
        """
def execute(inputs, context):
    if inputs["inspected"] == 0:
        verdict = "待抽检"
    elif inputs["defect_count"] <= inputs["allowed_defects"]:
        verdict = "达标"
    else:
        verdict = "超标"
    return {
        "inspected": inputs["inspected"],
        "defect_rate": inputs["defect_rate"],
        "allowed_defects": inputs["allowed_defects"],
        "verdict": verdict,
    }
""",
    )
    assistant = resource(
        7,
        "assistant",
        "批次质检助手",
        "并行统计抽检结果、换算次品限额，再汇总判定是否达标。可将次品数改为 21 查看超标结果。",
        INPUTS,
        EXPECTED,
    )
    assistant["nodes"] = [
        node(measured, "measured"),
        node(allowance, "allowance", y=182),
        node(
            decision,
            "decision",
            x=390,
            y=115,
            inspected="measured",
            defect_count="measured",
            defect_rate="measured",
            allowed_defects="allowance",
        ),
    ]
    assistant["outputs"] = {key: output("decision", key) for key in EXPECTED}
    return [*steps, *flows, assistant]
