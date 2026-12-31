"""Version-locked graph & schema checks. Neither imports nor executes user code."""

import ast
import hashlib
import json
import math
import re
from uuid import UUID

from jsonschema import Draft202012Validator as Validator
from jsonschema import SchemaError

from shared.branch_regex import compile_pattern


def ensure(flag, msg):
    if not flag:
        raise ValueError(msg)


def text(v):
    return isinstance(v, str) and bool(v.strip())


def canonical(value):
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
        ensure_ascii=False,
    ).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def key(spec):
    return (spec["uuid"], spec["version"])


def path_key(node):
    return node.replace("~", "~0").replace("/", "~1")


def file_format(field):
    """Match the desktop file picker, including older widget annotations."""
    ui = field.get("x-ui")
    widget = ui.get("widget") if isinstance(ui, dict) else None
    for fmt in (field.get("format"), widget, field.get("x-data-type")):
        if fmt in ("file", "save-file", "save_file"):
            return fmt.replace("_", "-")


def _extensions(field):
    ui = field.get("x-ui")
    raw = field.get("accept", ui.get("accept", []) if isinstance(ui, dict) else [])
    if isinstance(raw, str):
        raw = raw.split(",")
    ensure(isinstance(raw, list), "文件 accept 应为扩展名数组或逗号分隔的字符串")
    result = []
    for ext in raw:
        ensure(
            isinstance(ext, str)
            and re.fullmatch(r"(?:\*?\.)?[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*", ext.strip()),
            "文件扩展名无效，请使用 .xlsx 或 .csv 等格式",
        )
        result.append("." + ext.strip().lstrip("*.").lower())
    return tuple(result)


def check_files(field, value, *, stored=False, on_save=None):
    """File paths are runtime values, including those inside objects and arrays."""
    if not isinstance(field, dict):
        return
    fmt = file_format(field)
    if fmt:
        if stored:
            ensure(value == "", "文件路径只能在运行时提供，不能写入资源定义")
        else:
            ensure(text(value) and "\0" not in value, "文件路径无效")
            exts = _extensions(field)
            ensure(not exts or value.lower().endswith(exts), "文件扩展名不符合要求")
            if fmt == "save-file" and on_save is not None:
                on_save(value)
    elif isinstance(value, dict):
        props = field.get("properties", {})
        for name, item in value.items():
            rule = props.get(name, field.get("additionalProperties"))
            check_files(rule, item, stored=stored, on_save=on_save)
    elif isinstance(value, list) and "items" in field:
        for item in value:
            check_files(field["items"], item, stored=stored, on_save=on_save)


def script_alias(name, field, *, nested):
    """Only named properties of nested input objects may use anonymous keys."""
    if "x-wf-alias" not in field:
        return name
    ensure(nested and name is not None, "x-wf-alias 仅适用于嵌套输入对象的属性")
    alias = field["x-wf-alias"]
    ensure(
        isinstance(alias, str) and re.fullmatch(r"wf_key_[1-9][0-9]*", alias),
        "x-wf-alias 应为 wf_key_ 加不含前导零的正整数",
    )
    return alias


def schema_check(field, depth=0, *, output=False, name=None):
    ensure(depth < 16 and type(field) == dict, "参数结构错误或嵌套过深")
    script_name = script_alias(name, field, nested=depth > 1 and not output)
    ty = field.get("type")
    ensure(
        ty in ("string", "integer", "number", "boolean", "array", "object", "null"),
        "参数类型不支持",
    )
    if depth:
        ensure(text(field.get("description")), "每个字段均需参数说明")
    fmt = file_format(field)
    if fmt:
        ensure(ty == "string", "文件字段类型必须为 string")
        ensure(not output or fmt == "file", "save-file 仅适用于输入，输出请用 file")
        _extensions(field)
    if ty == "object":
        props = field.get("properties", {})
        ensure(set(field.get("required", [])) <= props.keys(), "必填字段不存在")
        script_names = set()
        for prop, item in props.items():
            ensure(re.fullmatch("[a-z_][a-z0-9_]*", prop), "参数名需为英文 snake_case")
            key = schema_check(item, depth + 1, output=output, name=prop)
            ensure(key not in script_names, "x-wf-alias 导致同一对象内的脚本字段名重复")
            script_names.add(key)
    if ty == "array" and field.get("items"):
        schema_check(
            {"description": "item", **field["items"]}, depth + 1, output=output
        )
    for key in ("default", "const"):
        if key in field:
            check_files(field, field[key], stored=True)
    for key in ("enum", "examples"):
        for value in field.get(key, []):
            check_files(field, value, stored=True)
    if "default" in field:
        ensure(
            not field.get("x-sensitive")
            and Validator(field).is_valid(field["default"]),
            "默认值不合法或包含敏感默认值",
        )
    return script_name


def safe_schema(schema, *, output=False):
    def walk(obj):
        if type(obj) == list:
            for a in obj:
                walk(a)
        if type(obj) == dict:
            for k, v in obj.items():
                ensure(not k.startswith("$") or k == "$schema", "禁止外部 Schema 引用")
                walk(v)

    walk(schema)
    try:
        Validator.check_schema(schema)
    except SchemaError as e:
        raise ValueError("Schema 格式不符合规范") from e
    ensure(
        isinstance(schema, dict) and schema.get("type") == "object",
        "根类型必须为 object",
    )
    schema_check(schema, output=output)
    ensure(
        schema.get("properties") or text(schema.get("description")),
        "空对象请说明无输入或无输出的原因",
    )


def _statement_kind(item):
    """Describe the AST node without exposing source, identifiers or values."""
    if isinstance(item, (ast.Assign, ast.AnnAssign)):
        return "非字面量赋值" if item.value is not None else "无初值的类型注解"
    if isinstance(item, ast.Expr) and isinstance(item.value, ast.Call):
        return "函数调用"
    if isinstance(item, ast.If):
        return "if 语句"
    return f"{type(item).__name__} 语句"


def validate_loop(kind, node):
    if "loop" not in node:
        return
    loop = node["loop"]
    ensure(kind == "assistant", "仅可在助手中配置流程循环")
    ensure(
        isinstance(loop, dict) and set(loop) - {"group"} == {"count", "interval_seconds"}
        and type(loop["count"]) is int and 0 <= loop["count"] <= 10000
        and type(loop["interval_seconds"]) is int
        and 1 <= loop["interval_seconds"] <= 86400,
        "循环次数须为 0–10000 的整数（0 表示持续循环），间隔须为 1–86400 秒的整数",
    )
    if "group" in loop:
        ensure(
            isinstance(loop["group"], str)
            and re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}", loop["group"]),
            "循环组标识须以英文字母开头，限 32 位英文字母、数字、下划线或短横线",
        )


def validate_conditions(kind, node, outputs):
    """One typed predicate per incoming assistant edge. Never evaluate script text."""
    if "conditions" not in node:
        return
    rules = node["conditions"]
    ensure(kind == "assistant" and isinstance(rules, dict), "只能在助手的流程连线上设置条件")
    for parent, rule in rules.items():
        ensure(parent in node.get("depends_on", []) and parent in outputs, "条件缺少对应的前驱连线")
        _validate_rule(rule, outputs[parent])


def _validate_rule(rule, field):
    ensure(isinstance(rule, dict) and not set(rule) - {"op", "path", "value"}, "分支条件无效")
    op = rule.get("op")
    ensure(op in ("always", "empty", "not_empty", "eq", "ne", "regex"), "分支判断方式无效")
    compare = op in ("eq", "ne", "regex")
    ensure(compare == ("value" in rule) and (op != "always" or "path" not in rule),
           "分支条件参数无效")
    if "path" not in rule and not compare:
        return
    path = rule.get("path")
    ensure(isinstance(path, str) and path.startswith("/"), "请选择要判断的输出字段")
    sensitive = _secret(field)
    for name in path[1:].split("/"):
        field = field.get("properties", {}).get(name)
        ensure(field is not None, "条件引用了不存在的输出字段")
        sensitive = sensitive or _secret(field)
    if compare:
        ensure(not sensitive, "敏感字段只能判空")
        value, ty = rule["value"], field["type"]
        if op == "regex":
            ensure(ty == "string" and not file_format(field), "正则表达式只能用于普通文本字段")
            compile_pattern(value)
            return
        valid = (
            (ty == "string" and isinstance(value, str) and len(value) <= 1024)
            or (ty == "boolean" and type(value) is bool)
            or (ty == "integer" and type(value) is int and abs(value) < 2**53)
            or (ty == "number" and (type(value) is float and math.isfinite(value)
                                    or type(value) is int and abs(value) < 2**53))
        )
        ensure(valid and not file_format(field), "分支比较值与字段类型不符")


def _secret(field):
    ui = field.get("x-ui")
    return (field.get("x-sensitive") or field.get("writeOnly") or field.get("x-data-type") == "secret"
            or isinstance(ui, dict) and ui.get("widget") in ("password", "credential"))


def loop_units(nodes):
    """Index each unit by its first member in graph order, including singletons."""
    units, leaders = {}, {}
    for node in nodes:
        name = node.get("loop", {}).get("group")
        member = node["id"]
        leader = leaders.setdefault(name, member) if name else member
        units.setdefault(leader, []).append(member)
    return units


def group_dependencies(nodes, dependencies):
    """Expand inter-group barriers without changing bindings or internal edges."""
    settings = {n["id"]: n.get("loop", {}) for n in nodes}
    if not any("group" in loop for loop in settings.values()):
        return dependencies
    members = {}
    for leader, unit in loop_units(nodes).items():
        loop = settings[leader]
        if "group" in loop:
            ensure(len(unit) >= 2, "循环组至少需要两个流程节点")
            ensure(
                all(settings[k] == loop for k in unit),
                "同一循环组的执行次数和间隔必须一致",
            )
        members.update(dict.fromkeys(unit, unit))
    expanded = {key: parents.copy() for key, parents in dependencies.items()}
    for key, parents in dependencies.items():
        for parent in parents:
            if parent not in members[key]:
                for target in members[key]:
                    expanded[target].update(members[parent])
    # An acyclic graph can become cyclic after grouping A and C in A → B → C.
    done = set()
    while len(done) < len(nodes):
        ready = {k for k, parents in expanded.items() if parents <= done} - done
        ensure(ready, "循环组与组外节点形成环路，请调整分组或连线")
        done.update(ready)
    return expanded


def loop_scope(members, dependencies, active):
    """Include the downstream graph, observing expanded group barriers."""
    scope = set(members)
    while downstream := {k for k in active if k not in scope and dependencies[k] & scope}:
        scope.update(downstream)
    return scope


def validate_round_ends(kind, nodes, outputs, dependencies):
    targets = [node for node in nodes if "end_round" in node or "exit_loop" in node]
    if not targets:
        return
    counts = {n["id"]: n["loop"]["count"] for n in nodes if "loop" in n}
    repeated = loop_scope([k for k, count in counts.items() if count != 1], dependencies, outputs)
    continuous = loop_scope([k for k, count in counts.items() if count == 0], dependencies, outputs)
    for node in targets:
        key = node["id"]
        if "end_round" in node:
            ensure(kind == "assistant" and key in repeated, "只能在助手循环内连到本轮结束")
            _validate_rule(node["end_round"], outputs[key])
        if "exit_loop" in node:
            ensure(kind == "assistant" and key in continuous, "只能在助手的持续循环内设置退出条件")
            _validate_rule(node["exit_loop"], outputs[key])
            ensure(node["exit_loop"]["op"] != "always", "退出循环必须指定判断条件")


def validate(spec, resolve):
    ensure(type(spec) == dict, "缺少定义")
    try:
        identifier = UUID(str(spec["uuid"]))
    except ValueError:
        # UUID parsing can include malformed input verbatim in the exception.
        raise ValueError("UUID 不合法") from None
    ensure(str(identifier) == spec["uuid"], "UUID 不合法")
    ensure(
        re.fullmatch(
            r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", spec["version"]
        ),
        "版本号格式应为 1.0.0",
    )
    kind = spec["kind"]
    ensure(kind in ["step", "workflow", "assistant"], "层级无效")
    ensure(text(spec.get("name")) and text(spec.get("description")), "名称和描述必填")
    ensure(
        spec["description"].strip() != spec["name"].strip(), "描述不能仅重复资源名称"
    )
    ensure(
        not {
            "status",
            "origin",
            "owner",
            "owner_id",
            "password",
            "api_key",
            "token",
            "source_path",
        }
        & spec.keys(),
        "禁止客户端提交授权、凭据、状态或本机路径字段",
    )
    ensure(
        type(spec.get("scenarios")) == list
        and spec["scenarios"]
        and all(map(text, spec["scenarios"])),
        "至少一个使用场景",
    )
    safe_schema(spec["input_schema"])
    safe_schema(spec["output_schema"], output=True)
    if kind == "step":
        ensure(
            not spec.get("nodes") and text(spec.get("code")),
            "步骤须包含代码，不能有子节点",
        )
        ensure(len(spec["code"].encode()) <= 5 * 1024**2, "脚本超过 5 MB")
        ensure(
            type(spec.get("timeout_seconds", 60)) == int
            and 0 < spec.get("timeout_seconds", 60) <= 3600,
            "超时范围 1–3600 秒",
        )
        ensure(type(spec.get("confirm_required", False)) == bool, "确认标记无效")
        ensure(isinstance(spec.get("dependencies", []), list), "依赖声明必须为数组")
        for dependency in spec.get("dependencies", []):
            ensure(
                isinstance(dependency, dict) and set(dependency) == {"name", "version"},
                "依赖需要名称和准确版本",
            )
            ensure(
                re.fullmatch(
                    r"[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?", dependency["name"]
                ),
                "依赖名称无效",
            )
            ensure(
                re.fullmatch(r"[0-9][A-Za-z0-9._+!-]*", dependency["version"]),
                "请指定精确依赖版本",
            )
        ensure(type(spec.get("idempotent", False)) == bool, "幂等标记无效")
        ensure(
            type(spec.get("max_retries", 0)) == int and spec.get("max_retries", 0) >= 0,
            "重试次数无效",
        )
        ensure(
            spec.get("idempotent") or not spec.get("max_retries"), "非幂等步骤禁止重试"
        )
        try:
            tree = ast.parse(spec["code"])
        except (SyntaxError, RecursionError) as e:
            raise ValueError(f"Python 语法错误，行 {getattr(e, 'lineno', '?')}") from e
        funcs = []
        for item in tree.body:
            if isinstance(item, ast.FunctionDef):
                if item.name == "execute":
                    funcs.append(item)
            elif not (
                isinstance(item, (ast.Import, ast.ImportFrom, ast.ClassDef))
                or (
                    isinstance(item, ast.Expr)
                    and isinstance(item.value, ast.Constant)
                    and type(item.value.value) == str
                )
            ):
                if isinstance(item, (ast.Assign, ast.AnnAssign)):
                    try:
                        ast.literal_eval(item.value)
                        continue
                    except (TypeError, ValueError):
                        pass
                raise ValueError(
                    f"业务逻辑必须放在函数内。第 {item.lineno} 行有顶层{_statement_kind(item)}，"
                    "请将该语句移入 execute(inputs, context) 或由它调用的辅助函数内。"
                )
        ensure(len(funcs) == 1, "必须有唯一 execute(inputs, context) 入口")
        args = funcs[0].args
        ensure(
            [a.arg for a in args.args] == ["inputs", "context"]
            and not (args.kwonlyargs or args.vararg or args.kwarg or args.posonlyargs),
            "入口参数应为 inputs, context",
        )
        return
    ensure("code" not in spec, "组合资源禁止存放代码")
    nodes = spec["nodes"]
    ensure(
        type(nodes) == list and 1 <= len(nodes) <= (30 if kind == "assistant" else 100),
        "节点数量不合法",
    )
    prior = {}
    outputs = {}

    def binding(b, goal, can_use):
        src = b["source"]
        if src == "constant":
            check_files(goal, b["value"], stored=True)
            ensure(
                not goal.get("x-sensitive") and Validator(goal).is_valid(b["value"]),
                "固定值类型错误或敏感值",
            )
            return
        if src == "input":
            schema = spec["input_schema"]
        elif src == "node":
            ensure(b["node"] in can_use, "来源节点必须是前驱")
            schema = prior[b["node"]]["output_schema"]
        else:
            raise ValueError("当前版本仅支持 input / node / constant")
        ensure(b["path"].startswith("/"), "映射路径应以 / 开头")
        for part in b["path"][1:].split("/"):
            schema = schema.get("properties", {}).get(part)
            ensure(schema is not None, "来源字段不存在")
        ensure(
            schema["type"] == goal["type"]
            or (schema["type"], goal["type"]) == ("integer", "number"),
            "参数类型不兼容",
        )

    def connect(bindings, schema, can_use):
        props = schema.get("properties", {})
        for param in schema.get("required", []):
            ensure(
                param in bindings
                or ("default" in props[param] and schema is not spec["output_schema"]),
                f"缺少映射 {param}",
            )
        for k, b in bindings.items():
            ensure(k in props, f"未声明目标参数 {k}")
            binding(b, props[k], can_use)

    for node in nodes:
        validate_loop(kind, node)
        ensure(type(node.get("confirm_required", False)) == bool, "节点确认标记无效")
        ensure(
            node.get("join_policy", "all_success") == "all_success"
            and node.get("failure_policy", "stop") == "stop",
            "当前仅支持全部成功后继续，失败停止",
        )
        nid = node["id"]
        ensure(
            text(nid) and nid != "@output" and nid not in prior, "节点标识重复或无效"
        )
        child = resolve(*key(node))
        ensure(
            child["kind"] == ("step" if kind == "workflow" else "workflow"),
            "资源层级不匹配",
        )
        deps = node.get("depends_on", [])
        ensure(
            isinstance(deps, list)
            and len(set(deps)) == len(deps)
            and set(deps) <= prior.keys(),
            "依赖必须按拓扑序定义",
        )
        validate_conditions(kind, node, outputs)
        connect(
            node.get("bindings", {}),
            child["input_schema"],
            prior if kind == "workflow" else set(deps),
        )
        prior[nid] = child
        outputs[nid] = child["output_schema"]
    dependencies = group_dependencies(nodes, {n["id"]: set(n.get("depends_on", [])) for n in nodes})
    validate_round_ends(kind, nodes, outputs, dependencies)
    connect(spec.get("outputs", {}), spec["output_schema"], prior)


def walk(root, resolve):
    """Yield each use (not just each unique resource) in post-order."""

    def visit(obj, path):
        ensure(path.count("/") <= 2, "非法图深度")
        for node in obj.get("nodes", []):
            yield from visit(resolve(*key(node)), path + "/" + path_key(node["id"]))
        yield path, obj

    yield from visit(root, "")
