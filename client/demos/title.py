"""Harmless acceptance fixture: inspectable text processing only."""

INPUTS = {"text": "  hello    本地工作流  "}
EXPECTED = {"result": "HELLO 本地工作流"}


def examples():
    def schema(name):
        return {
            "type": "object",
            "properties": {
                name: {
                    "type": "string",
                    "description": "待处理文本" if name == "text" else "标准化文本",
                }
            },
            "required": [name],
            "additionalProperties": False,
        }

    def make(i, kind, name, desc):
        return dict(
            uuid=f"8bf9dacc-acc1-4742-912a-{i:012}",
            version="1.0.0",
            name=name,
            description=desc,
            kind=kind,
            scenarios=["整理报表标题"],
            category="文本处理",
            input_schema=schema("text"),
            output_schema=schema("result"),
        )

    a = make(1, "step", "整理空格", "删除首尾空格并合并内部连续空白。")
    a["code"] = (
        'def execute(inputs, context):\n    return {"result": " ".join(inputs["text"].split())}\n'
    )
    b = make(2, "step", "英文转大写", "保留中文，将英文字母转换为大写。")
    b["code"] = (
        'def execute(inputs, context):\n    return {"result": inputs["text"].upper()}\n'
    )

    def node(spec, n, prev=None):
        src = (
            dict(source="node", node=prev, path="/result")
            if prev
            else dict(source="input", path="/text")
        )
        return dict(
            id=n,
            uuid=spec["uuid"],
            version=spec["version"],
            depends_on=[prev] if prev else [],
            bindings={"text": src},
        )

    def output(n):
        return {"result": {"source": "node", "node": n, "path": "/result"}}

    w = make(3, "workflow", "标题标准化", "依次整理空格和转换英文大小写。")
    w.update(nodes=[node(a, "trim"), node(b, "upper", "trim")], outputs=output("upper"))
    x = make(4, "assistant", "报表标题助手", "执行标题标准化流程并返回处理后的文本。")
    x.update(nodes=[node(w, "normalize")], outputs=output("normalize"))
    return [a, b, w, x]
