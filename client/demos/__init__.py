"""Bundled, versioned examples. Loading a demo never executes its steps."""

from pathlib import Path

NAMES = ("title", "quality", "excel")


def definitions(name):
    if name == "title":
        from .title import examples
    elif name == "quality":
        from .quality import examples
    elif name == "excel":
        from .excel import examples
    else:
        raise ValueError("未知示例")
    return examples()


def run_example(app, name, output=None):
    """Run only the built-in examples explicitly selected on the command line."""
    if name == "excel" and output is None:
        raise ValueError("请用 --output 指定用于存放 Excel 样表和汇总表的新目录")
    if name != "excel" and output is not None:
        raise ValueError("--output 仅用于 Excel 示例")
    specs = definitions(name)
    app.action({"action": "seed", "demo": name})

    def run(spec, inputs):
        return app.action(
            dict(
                action="run",
                uuid=spec["uuid"],
                version=spec["version"],
                confirmed=True,
                inputs=inputs,
            ),
            # A command-line invocation explicitly selects the bundled steps,
            # never a user-supplied resource with the same display name.
            confirm=lambda candidate: candidate == spec,
        )

    if name == "excel":
        folder = Path(output).expanduser().resolve()
        folder.mkdir(parents=True, exist_ok=True)
        source = folder / "orders.xlsx"
        target = folder / "summary.xlsx"
        if any(p.exists() or p.is_symlink() for p in (source, target)):
            raise FileExistsError("请指定新目录，避免覆盖 orders.xlsx 或 summary.xlsx")
        sample = run(specs[0], {"destination": str(source)})
        result = run(
            specs[-1], {"source": sample["result"], "destination": str(target)}
        )
        return {"source": sample["result"], **result}
    if name == "quality":
        from .quality import INPUTS
    else:
        from .title import INPUTS
    return run(specs[-1], INPUTS)
