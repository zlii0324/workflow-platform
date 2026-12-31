"""Native, local-only execution for trusted, authorized, version-pinned resources.

Caller authenticates the source and authorizes the entire invocation path.
A subprocess separates Python state, NOT user account permissions.
"""

from __future__ import annotations

import ast
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from contextlib import nullcontext
from datetime import datetime
from pathlib import Path

from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from referencing import Registry

from client.engine.debug import Control, open_journal, preview, trim_logs
from client.engine.dependencies import DependencyError, prepare, venv_python
from client.engine.processes import resident_tree, terminate
from shared.branch_regex import compile_pattern
from shared.protocol import (
    check_files, group_dependencies, loop_scope, loop_units, script_alias,
    validate_conditions, validate_loop, validate_round_ends,
)

_WORKER = Path(__file__).resolve().with_name("worker.py")
_DESKTOP = threading.Lock()
_PROMPT = threading.Lock()
_HEARTBEAT_SECONDS = 15
_STOP_GRACE_SECONDS = 2
_LOOP_JOURNAL_BYTES = 4 * 1024 * 1024
_ENV_KEYS = {
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
    "LC_ALL",
    "TZ",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XAUTHORITY",
}


class RunnerError(RuntimeError):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message or code
        self.script_line = None
        self.iteration = None
        super().__init__(code + (": " + message if message else ""))


def _now():
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _pointer(data, path):
    if (
        not isinstance(path, str)
        or (path and not path.startswith("/"))
        or re.search("~(?![01])", path)
    ):
        raise RunnerError("INVALID_ARGUMENT", "JSON Pointer")
    try:
        for token in path.split("/")[1:]:
            key = token.replace("~1", "/").replace("~0", "~")
            if isinstance(data, list):
                if not re.fullmatch("0|[1-9][0-9]*", key):
                    raise ValueError()
                key = int(key)
            data = data[key]
    except (KeyError, ValueError, TypeError, IndexError):
        raise RunnerError("INPUT_VALIDATION_ERROR", "未找到映射来源") from None
    return data


_MISSING = object()


def _read_field(output, path):
    """A missing optional output is empty, but it cannot pass an inequality test."""
    try:
        return _pointer(output, path)
    except RunnerError as exc:
        if exc.code != "INPUT_VALIDATION_ERROR":
            raise
        return _MISSING


def _has_data(value):
    if isinstance(value, dict):
        return any(_has_data(item) for item in value.values())
    if isinstance(value, list):
        return bool(value)
    if isinstance(value, str):
        return bool(value.strip())
    return value is not None and value is not _MISSING  # 0 and False are data.


def _matches(rule, output):
    op = rule["op"]
    if op == "always":
        return True
    value = _read_field(output, rule.get("path", ""))
    if op in ("empty", "not_empty"):
        return _has_data(value) == (op == "not_empty")
    if op == "regex":
        return isinstance(value, str) and compile_pattern(rule["value"]).search(value) is not None
    return value is not _MISSING and (value == rule["value"]) == (op == "eq")


def _map(bindings, inputs, completed, target):
    mapped = {}
    for name, binding in bindings.items():
        source = binding["source"]
        if source == "constant":
            mapped[name] = binding["value"]
        elif source in ("input", "node"):
            data = inputs if source == "input" else completed[binding["node"]]
            try:
                mapped[name] = _pointer(data, binding.get("path", ""))
            except RunnerError as error:
                if error.code != "INPUT_VALIDATION_ERROR" or (
                    name in target.get("required", [])
                    and "default" not in target["properties"][name]
                ):
                    raise
                # Leave absent optional inputs unset so _validate can apply defaults.
        elif source != "default":
            raise RunnerError("INVALID_ARGUMENT", "不支持的参数来源")
    return mapped


def _predecessors(spec):
    nodes = spec["nodes"]
    if not nodes:
        raise RunnerError("STEP_FORMAT_ERROR", "节点不能为空")
    deps = {}
    for index, node in enumerate(nodes):
        validate_loop(spec["kind"], node)
        key = node["id"]
        if not isinstance(key, str) or not key or key in deps:
            raise RunnerError("STEP_FORMAT_ERROR", "节点标识必须唯一")
        deps[key] = set(node.get("depends_on", []))
        for binding in node.get("bindings", {}).values():
            if binding.get("source") == "node":
                deps[key].add(binding["node"])
        if spec["kind"] == "workflow" and index:
            deps[key].add(nodes[index - 1]["id"])
    if any(
        b.get("source") == "node" and b.get("node") not in deps
        for b in spec.get("outputs", {}).values()
    ):
        raise RunnerError("STEP_FORMAT_ERROR", "输出引用了未知节点")
    done = set()
    while len(done) != len(nodes):
        ready = {k for k, d in deps.items() if d <= done} - done
        if not ready:
            raise RunnerError("STEP_FORMAT_ERROR", "循环或未知节点引用")
        done.update(ready)
    return deps, group_dependencies(nodes, deps)


class _WorkflowRounds:
    """Keep per-round outputs valid until every consumer of that round finishes."""

    def __init__(self, nodes, dependencies, continuous, workspace):
        self.nodes = nodes.copy()
        self.workspace = workspace
        # Debug-from may start at a follower without the original loop root.
        self.labels = {k: 1 for k, node in nodes.items() if "exit_loop" in node}
        self.due = {}
        self.directories = {}
        self.scopes = {}
        self.skipped = {}
        self.end_sources = set()
        self.ending = set()
        self.regions = {}
        # Debug-from can omit some members, including the original leader.
        self.members = loop_units(nodes.values())
        for key, members in self.members.items():
            if "loop" not in nodes[key]:
                continue
            count = nodes[key]["loop"]["count"]
            scope = loop_scope(members, dependencies, nodes)
            # A draft or single-step run samples a continuous loop once.
            self.labels.update(dict.fromkeys(scope, 1))
            if count != 1:
                self.regions[key] = scope
                if count or continuous:
                    self.scopes[key] = scope

        # Independent loops keep their own clocks. Loops at the same nesting
        # level with a shared consumer must advance together at the join.
        self.joins = []
        pending = set(self.scopes)
        while pending:
            roots = pending.difference(*(self.scopes[k] - {k} for k in pending))
            pending -= roots
            while roots:
                key = roots.pop()
                group, scope = {key}, self.scopes[key].copy()
                while linked := {k for k in roots if self.scopes[k] & scope}:
                    roots -= linked
                    group.update(linked)
                    scope.update(*(self.scopes[k] for k in linked))
                self.joins.append((group, scope))

    def finish(self, key, output):
        rule = self.nodes[key].get("end_round")
        if not rule or not _matches(rule, output):
            return
        self.end_sources.add(key)
        # End only the innermost owning loop(s). A join may belong to two
        # parallel clocks, whereas an unrelated loop must remain independent.
        owners = {root for root, scope in self.regions.items() if key in scope}
        now = time.monotonic()
        for root in owners:
            if (owners - {root}) & self.regions[root]:
                continue
            self.ending.add(root)
            # A sleeping inner loop has already processed this input. Cancel
            # its queued retry without suppressing new work on other edges.
            for pending in self.due.keys() & self.regions[root]:
                if self.due[pending] > now:
                    del self.due[pending]
                    self.skipped[pending] = "round_ended"

    def skip_reason(self, node, parents, completed):
        if node["id"] in self.skipped:
            return self.skipped[node["id"]]
        # Only real edges carry data. Group barriers control timing, not routing.
        for parent in sorted(parents):
            if parent in self.skipped:
                return self.skipped[parent]
            output = completed[parent]
            rule = node.get("conditions", {}).get(parent)
            # Closing a round still delivers its data. An explicit condition
            # can opt into empty inputs only when the source did not close it.
            closing = parent in self.end_sources
            if closing or (rule is None and parent in self.labels):
                # Count, timestamp and other unrelated metadata must not wake a
                # consumer bound only to an empty list of messages.
                paths = [b.get("path", "") for b in node.get("bindings", {}).values()
                         if b["source"] == "node" and b["node"] == parent]
                if not any(_has_data(_read_field(output, path)) for path in paths or [""]):
                    return "round_ended" if closing else "no_output"
            if rule is not None and not _matches(rule, output):
                return "condition_unmet"

    def omit_output(self, binding, completed):
        if binding["source"] != "node":
            return False
        key = binding["node"]
        return key in self.skipped or (
            key in self.end_sources
            and not _has_data(_read_field(completed[key], binding.get("path", "")))
        )

    def begin(self, key, reason):
        self.due.pop(key, None)
        if reason:
            self.skipped[key] = reason
        elif any(key in scope for scope in self.scopes.values()):
            # Final outputs survive assistant schema validation. The enclosing
            # run directory owns final rounds and cleanup on failure or stop.
            self.directories[key] = tempfile.mkdtemp(dir=self.workspace, prefix="round-")
        return self.labels.get(key), self.directories.get(key)

    def _inactive(self, key):
        # Finish processing the current input before advancing a closing
        # parent. Do not start another inner iteration on the same input.
        closing_parent = any(root != key and key in self.regions[root] for root in self.ending)
        return closing_parent or all(n in self.skipped for n in self.members[key])

    def _can_repeat(self, key):
        count = self.nodes[key]["loop"]["count"]
        return count == 0 or (self.labels[key] < count and not self._inactive(key))

    def advance(self, todo, completed):
        # Resolve inner loops first. Requeuing any descendant prevents its
        # parent from advancing before that inner loop has exhausted its count.
        waiting = []
        for roots, scope in reversed(self.joins):
            if not scope <= completed.keys():
                continue
            repeat = set()
            for key in roots:
                if not self._can_repeat(key):
                    continue
                # An inactive inner loop needs new input from its parent.
                # A top-level continuous loop must still wait and retry even
                # if every entry condition rejected the fixed upstream input.
                if self._inactive(key) and any(
                    parent != key and key in region and self._can_repeat(parent)
                    for parent, region in self.scopes.items()
                ):
                    continue
                repeat.add(key)
            if not repeat:
                continue
            # Invalidate all affected results at once. A shorter finite branch
            # keeps its last result for joins with a longer sibling.
            affected = set().union(*(self.scopes[k] for k in repeat))
            for key in repeat:
                self.labels.update(dict.fromkeys(self.scopes[key], self.labels[key] + 1))
            # An inner loop starts a new sequence for each new outer input.
            # Set this before dispatch so branch completion order cannot
            # override the inner iteration number at a shared consumer.
            for key in (affected - repeat) & self.scopes.keys():
                self.labels.update(dict.fromkeys(self.scopes[key], 1))
            now = time.monotonic()
            for key in self.nodes:
                if key in repeat:
                    # Do not label the whole round empty when only one parallel
                    # consumer had nothing to process.
                    active = self.scopes[key] - self.skipped.keys()
                    empty = (not any(_has_data(completed[n]) for n in active)
                             or (len(active) == 1 and any(
                                 self.skipped.get(n) in ("no_output", "round_ended")
                                 for n in self.scopes[key]
                             )))
                    flags = {}
                    if empty:
                        flags["no_output"] = True
                    if key in self.ending:
                        flags["round_ended"] = True
                    waiting.append((key, flags))
                    deadline = now + self.nodes[key]["loop"]["interval_seconds"]
                    self.due.update(dict.fromkeys(self.members[key], deadline))
            self.ending.difference_update(affected)
            self.end_sources.difference_update(affected)
            for key in self.nodes:
                if key not in affected:
                    continue
                del completed[key]
                self.skipped.pop(key, None)
                directory = self.directories.pop(key, None)
                if directory:
                    shutil.rmtree(directory)
                todo[key] = self.nodes[key]
        return waiting


def _check_step(spec):
    code = spec.get("code")
    if not isinstance(code, str) or len(code.encode()) > 5 * 1024 * 1024:
        raise RunnerError("STEP_FORMAT_ERROR", "无效的步骤代码")
    try:
        entries = [
            e
            for e in ast.parse(code).body
            if isinstance(e, ast.FunctionDef) and e.name == "execute"
        ]
    except (SyntaxError, ValueError, RecursionError):
        raise RunnerError("STEP_FORMAT_ERROR", "Python 语法错误") from None
    if len(entries) != 1 or [a.arg for a in entries[0].args.args] != [
        "inputs",
        "context",
    ]:
        raise RunnerError("STEP_FORMAT_ERROR", "execute(inputs, context)")
    timeout = spec.get("timeout_seconds", 60)
    if type(timeout) is not int or not 1 <= timeout <= 3600:
        raise RunnerError("INVALID_ARGUMENT", "timeout_seconds")
    for field in ("max_retries", "retry_interval_seconds"):
        value = spec.get(field, 0)
        if type(value) is not int or value < 0:
            raise RunnerError("INVALID_ARGUMENT", field)


def _strict_json(data):
    try:
        return json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise RunnerError("SERIALIZATION_ERROR") from None


def _apply_defaults(schema, value):
    if isinstance(value, dict):
        for key, rule in schema.get("properties", {}).items():
            if key not in value and "default" in rule:
                value[key] = copy.deepcopy(rule["default"])
            if key in value:
                _apply_defaults(rule, value[key])
    elif isinstance(value, list) and isinstance(schema.get("items"), dict):
        for item in value:
            _apply_defaults(schema["items"], item)


def _script_view(field, name=None, depth=0):
    """Build a key projection from the schema. Skip data walks for unaliased inputs."""
    if not isinstance(field, dict):
        return name, None
    try:
        target = script_alias(name, field, nested=depth > 1)
    except ValueError as exc:
        raise RunnerError("STEP_FORMAT_ERROR", str(exc)) from None
    fields = {}
    names = set()
    for key, child in field.get("properties", {}).items():
        alias, project = _script_view(child, key, depth + 1)
        if alias in names:
            raise RunnerError("STEP_FORMAT_ERROR", "步骤输入字段别名重复")
        names.add(alias)
        if alias != key or project:
            fields[key] = alias, project
    items = None
    if "items" in field:
        _, items = _script_view(field["items"], depth=depth + 1)
    if not fields and not items:
        return target, None

    def apply(value):
        if items and isinstance(value, list):
            return [items(item) for item in value]
        if not fields or not isinstance(value, dict):
            return value
        result = {}
        for key, data in value.items():
            # An extra property cannot occupy even an absent optional field's alias.
            if key in names and key not in field["properties"]:
                raise RunnerError(
                    "INPUT_VALIDATION_ERROR", "额外字段与步骤输入别名冲突"
                )
            alias, project = fields.get(key, (key, None))
            result[alias] = project(data) if project else data
        return result

    return target, apply


def _require_new_file(value):
    # Check even dangling symlinks. Writers still need exclusive creation
    # because a different process may create the file after this check.
    try:
        os.lstat(value)
    except FileNotFoundError:
        return
    except OSError:
        raise RunnerError("PERMISSION_DENIED", "无法检查另存位置") from None
    raise RunnerError("FILE_ALREADY_EXISTS", "另存位置已存在，请换一个新文件名")


def _validate(spec, direction, data):
    value = json.loads(_strict_json(data))
    schema = dict(spec[direction + "_schema"])
    schema.setdefault("additionalProperties", False)
    if direction == "input":
        _apply_defaults(schema, value)
    # An empty registry prevents automatic network resolution of JSON references.
    error = next(
        Draft202012Validator(schema, registry=Registry()).iter_errors(value), None
    )
    if error or not isinstance(value, dict):
        location = "/".join(map(str, error.absolute_path)) if error else ""
        raise RunnerError(direction.upper() + "_VALIDATION_ERROR", "/" + location)
    try:
        check_files(schema, value, on_save=_require_new_file if direction == "input" else None)
    except ValueError as exc:
        raise RunnerError(direction.upper() + "_VALIDATION_ERROR", str(exc)) from None
    return value


class Runner:
    """One active execution per instance. Use a new instance for concurrent runs."""

    def __init__(
        self,
        workspace: Path,
        resolve,
        confirm=None,
        on_event=None,
        control=None,
        debug=None,
        resident=None,
        loop=False,
        preapproved=False,
    ):
        self.workspace = Path(workspace).resolve()
        self.resolve = resolve
        self.confirm = confirm
        self.on_event = on_event
        self.debug = debug or {}
        # Already checked against the saved local graph in Local.action().
        self._resident = resident
        self._loop = loop
        self._background = bool(resident or loop)
        self._preapproved = preapproved
        self.control = control or Control()
        self._external = control is not None
        self._cancel = self.control.cancelled
        self._busy = threading.Lock()
        self._journal_lock = threading.Lock()
        self.last_execution_id = None

    def cancel(self):
        self.control.command("cancel")

    def pause(self):
        self.control.command("pause")

    def resume(self):
        self.control.command("resume")

    def step(self):
        self.control.command("step")

    def _gate(self):
        if self._cancel.is_set():
            raise RunnerError("USER_CANCELLED")

    def _round(self, path):
        if path and path[0] in self._iterations:
            return {"iteration": self._iterations[path[0]]}
        return {}

    def _check_loop_exit(self, node, output):
        rule = node.get("exit_loop")
        if not self._loop_exited and rule and _matches(rule, output):
            self._loop_exited = True
            child = self._specs[node["uuid"], node["version"]]
            self._record("loop_exit", child, [node["id"]], loop_exited=True)

    def _failure(self, spec, path, error, **details):
        if path:
            error.iteration = self._iterations.get(path[0])
        status = {"USER_CANCELLED": "cancelled", "TIMEOUT": "timeout"}.get(
            error.code, "failed"
        )
        if error.iteration:
            details["iteration"] = error.iteration
        self._record(status, spec, path, error_code=error.code, **details)

    def _record(self, status, spec, path, *, inputs=None, outputs=None, **details):
        # Use a whitelist. No user values, filenames, tracebacks, environment, or logs.
        event = {
            "execution_id": self.last_execution_id,
            "status": status,
            "at": _now(),
            "node_path": path,
            "uuid": spec["uuid"],
            "version": spec["version"],
            **self._round(path),
            **details,
        }
        if inputs is not None:
            event["input_count"] = len(inputs)
        if outputs is not None:
            event["output_count"] = len(outputs)
        with self._journal_lock:
            # After the append budget, retain one final snapshot per node so a
            # late error still identifies the correct round in local history.
            if self._has_loops and path and self._journal.tell() >= _LOOP_JOURNAL_BYTES:
                self._latest[tuple(path)] = event
            else:
                if not path and self._latest:
                    for latest in self._latest.values():
                        self._journal.write(_strict_json(dict(latest, snapshot=True)) + b"\n")
                    self._latest.clear()
                self._journal.write(_strict_json(event) + b"\n")
                self._journal.flush()
            if self.on_event:
                live = {**event, "name": spec.get("name", spec["uuid"])}
                for key, value in (("inputs", inputs), ("outputs", outputs)):
                    if value is not None and not self._background:
                        summary = preview(value, spec[key[:-1] + "_schema"])
                        live[key] = (
                            summary
                            if len(_strict_json(summary)) < 16384
                            else "预览超过 16 KB"
                        )
                self.on_event(live)

    def _freeze(self, spec):
        if spec.get("status", "ready") not in ("ready", "deprecated"):
            raise RunnerError("PERMISSION_DENIED", "资源不可用")
        for direction in ("input", "output"):
            schema = spec[direction + "_schema"]
            Draft202012Validator.check_schema(schema)
        kind = spec["kind"]
        if kind == "step":
            _check_step(spec)
            if spec.get("platforms") and self._platform not in spec["platforms"]:
                raise RunnerError("PLATFORM_UNSUPPORTED")
            return
        child_kind = {"workflow": "step", "assistant": "workflow"}.get(kind)
        if not child_kind:
            raise RunnerError("STEP_FORMAT_ERROR", "未知资源类型")
        _, dependencies = _predecessors(spec)
        outputs = {}
        for node in spec["nodes"]:
            validate_conditions(kind, node, outputs)
            key = node["uuid"], node["version"]
            if key not in self._specs:
                child = copy.deepcopy(self.resolve(*key))
                if not child or (child.get("uuid"), child.get("version")) != key:
                    raise RunnerError("INTEGRITY_ERROR", "引用版本不匹配")
                if child.get("kind") != child_kind:
                    raise RunnerError("STEP_FORMAT_ERROR", "资源层级不匹配")
                self._specs[key] = child
                self._freeze(child)
            elif self._specs[key]["kind"] != child_kind:
                raise RunnerError("STEP_FORMAT_ERROR", "资源层级不匹配")
            outputs[node["id"]] = self._specs[key]["output_schema"]
        validate_round_ends(kind, spec["nodes"], outputs, dependencies)

    def run(self, root: dict, inputs: dict) -> dict:
        if not self._busy.acquire(blocking=False):
            raise RunnerError("RUNNER_BUSY")
        try:
            if not self._external:
                self._cancel.clear()
                self.control.command("pause" if self.debug.get("paused") else "resume")
            self.last_execution_id = uuid.uuid4().hex
            self._platform = {"darwin": "macos", "win32": "windows"}.get(
                sys.platform, sys.platform
            )
            self._specs = {}
            self._confirmed_paths = set()
            self._iterations = {}
            self._latest = {}
            spec = copy.deepcopy(root)
            self._assistant = spec["uuid"] if spec["kind"] == "assistant" else None
            workflows = spec["nodes"] if self._assistant else ()
            self._has_loops = any("loop" in n for n in workflows)
            self._no_output = False
            self._loop_exited = False
            for name in ("logs", "temp"):
                directory = self.workspace / name
                if directory.is_symlink():
                    raise RunnerError("PERMISSION_DENIED", "运行目录不能是软链接")
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            trim_logs(self.workspace / "logs")
            journal = self.workspace / "logs" / (self.last_execution_id + ".jsonl")
            with (
                open_journal(journal) as self._journal,
                tempfile.TemporaryDirectory(
                    dir=self.workspace / "temp", prefix="run-"
                ) as work,
            ):
                self._work = Path(work)
                started = time.monotonic()
                self._record("preparing", spec, [])
                try:
                    self._freeze(
                        spec
                    )  # no child process until all references have resolved
                    continuous = any(n.get("loop", {}).get("count") == 0 for n in workflows)
                    if self._loop and (not continuous or self._resident or self.debug):
                        raise RunnerError("INVALID_ARGUMENT", "长期运行需要设置持续循环的助手")
                    if continuous and not self._loop and not (
                        self.debug.get("mode") in ("only", "from")
                        or self.debug.get("paused") or self.debug.get("draft")
                    ):
                        raise RunnerError("INVALID_ARGUMENT", "请在助手库启动持续循环助手")
                    if self._resident and (
                        not self._assistant or self.debug
                        or self._specs.get(self._resident, {}).get("kind") != "step"
                    ):
                        raise RunnerError("INVALID_ARGUMENT", "常驻运行需要完整助手及其引用的步骤版本")
                    self._gate()
                    try:
                        self._venv = prepare(
                            self.workspace,
                            [spec, *self._specs.values()],
                            cancelled=self._cancel.is_set,
                        )
                    except DependencyError as exc:
                        raise RunnerError(exc.code, exc.message) from None
                    if self.debug.get("mode") == "only":
                        node = next(
                            (
                                n
                                for n in spec.get("nodes", [])
                                if n["id"] == self.debug.get("node")
                            ),
                            None,
                        )
                        if not node:
                            raise RunnerError("INVALID_ARGUMENT", "未知起点")
                        child = self._specs[node["uuid"], node["version"]]
                        if node.get("loop", {}).get("count", 1) != 1 or "exit_loop" in node:
                            self._iterations[node["id"]] = 1
                        result = self._run_node(
                            child,
                            inputs,
                            [node["id"]],
                            spec["uuid"] if spec["kind"] == "workflow" else None,
                            node.get("confirm_required", False),
                        )
                        self._check_loop_exit(node, result)
                    else:
                        result = self._run_node(spec, inputs, [], None, False)
                except RunnerError as error:
                    self._failure(
                        spec, [], error,
                        duration_ms=round((time.monotonic() - started) * 1000),
                    )
                    raise
                self._record(
                    "success",
                    spec,
                    [],
                    **({"no_output": True} if self._no_output else {}),
                    **({"loop_exited": True} if self._loop_exited else {}),
                    duration_ms=round((time.monotonic() - started) * 1000),
                )
                return result
        except (SchemaError, KeyError, ValueError, TypeError, AttributeError):
            raise RunnerError("STEP_FORMAT_ERROR") from None
        finally:
            self._specs = {}
            self._busy.release()

    def _run_node(self, spec, raw, path, workflow, require_confirmation, *, directory=None):
        self._gate()
        listener = self._resident == (spec["uuid"], spec["version"])
        try:
            inputs = _validate(spec, "input", raw)
        except RunnerError as error:
            if spec["kind"] == "workflow" and path:
                self._failure(spec, path, error)
            else:
                self._record("step_failed", spec, path, error_code=error.code)
            raise

        def request_confirmation():
            if self._preapproved:
                return
            if (
                require_confirmation
                or listener
                or spec.get("confirm_required")
                or spec.get("origin") in ("generated", "imported")
            ):
                with _PROMPT:
                    self._gate()
                    if tuple(path) in self._confirmed_paths:
                        return
                    self._record("waiting", spec, path)
                    if (
                        self.confirm is None
                        or self.confirm(copy.deepcopy(spec), copy.deepcopy(inputs))
                        is not True
                    ):
                        raise RunnerError("USER_CANCELLED")
                    self._confirmed_paths.add(tuple(path))

        kind = spec["kind"]
        if kind != "step":
            start = time.monotonic()
            try:
                request_confirmation()
                self._record("running", spec, path, inputs=inputs)
                result = self._graph(spec, inputs, path, directory)
            except RunnerError as error:
                if path:
                    self._failure(spec, path, error, duration_ms=round((time.monotonic() - start) * 1000))
                raise
            if path:
                self._record(
                    "success",
                    spec,
                    path,
                    outputs=result,
                    duration_ms=round((time.monotonic() - start) * 1000),
                )
            return result
        lock = (
            _DESKTOP
            if "desktop_control" in spec.get("capabilities", [])
            else nullcontext()
        )
        with lock:
            self.control.enter(
                lambda: self._record("paused", spec, path, inputs=inputs)
            )
            self._gate()
            request_confirmation()
            retries = spec.get("max_retries", 0) if not listener and spec.get("idempotent") else 0
            for attempt in range(1, retries + 2):
                self._gate()
                start = time.monotonic()
                self._record("running", spec, path, attempt=attempt, inputs=inputs)
                try:
                    data = self._worker(spec, inputs, path, workflow, attempt, directory)
                    outputs = _validate(spec, "output", data)
                except RunnerError as err:
                    self._record(
                        "step_failed",
                        spec,
                        path,
                        attempt=attempt,
                        error_code=err.code,
                        **({"script_line": err.script_line} if err.script_line else {}),
                        duration_ms=round((time.monotonic() - start) * 1000),
                    )
                    if attempt > retries or err.code != "CONNECTION_REFUSED":
                        raise
                    self._cancel.wait(spec.get("retry_interval_seconds", 3))
                else:
                    self._record(
                        "step_success",
                        spec,
                        path,
                        outputs=outputs,
                        attempt=attempt,
                        duration_ms=round((time.monotonic() - start) * 1000),
                    )
                    return outputs

    def _graph(self, spec, inputs, path, directory):
        edges, dependencies = _predecessors(spec)
        todo = {n["id"]: n for n in spec["nodes"]}
        completed = {}
        start = None
        if not path and self.debug.get("mode") == "from":
            start = self.debug.get("node")
            if start not in todo:
                raise RunnerError("INVALID_ARGUMENT", "未知起点")
            # Follow original edges only. Group barriers affect scheduling but
            # cannot turn a skipped parallel member into an active debug node.
            active = {start}
            for _ in todo:
                active.update(
                    k for k, parents in edges.items() if parents & active
                )
            bindings = [spec.get("outputs", {})] + [
                todo[k].get("bindings", {}) for k in active if k != start
            ]
            needed = {
                b["node"]
                for group in bindings
                for b in group.values()
                if b["source"] == "node"
            } - active
            needed.update(
                parent for k in active if k != start
                for parent, rule in todo[k].get("conditions", {}).items()
                if rule["op"] != "always" and parent not in active
            )
            for key in list(todo):
                node = todo[key]
                child = self._specs[node["uuid"], node["version"]]
                if key == start:
                    _validate(child, "input", self.debug.get("inputs", {}))
                if key not in active:
                    if key in needed:
                        try:
                            completed[key] = _validate(
                                child, "output", self.debug.get("previous", {}).get(key)
                            )
                        except RunnerError:
                            raise RunnerError(
                                "INPUT_VALIDATION_ERROR",
                                "请补齐跳过节点 " + key + " 的输出",
                            ) from None
                    else:
                        completed[key] = {}
                    self._record("skipped", child, [key])
                    del todo[key]
        parallel = spec["kind"] == "assistant"
        running = {}
        rounds = _WorkflowRounds(todo, dependencies, self._loop, self._work) if parallel else None
        # Execute strict workflows in-order. Only the assistant level creates threads.
        with ThreadPoolExecutor(max_workers=5) if parallel else nullcontext() as pool:
            try:
                while todo or running:
                    self._gate()
                    now = time.monotonic()
                    ready = [
                        key for key in todo
                        if (not rounds or rounds.due.get(key, 0) <= now)
                        and dependencies[key] <= completed.keys()
                    ]
                    for key in ready:
                        if len(running) >= 5:
                            break
                        self._gate()
                        node = todo.pop(key)
                        child = self._specs[node["uuid"], node["version"]]
                        if rounds:
                            if self._loop_exited:
                                reason = "loop_exited"
                            else:
                                reason = None if key == start else rounds.skip_reason(node, edges[key], completed)
                            iteration, work = rounds.begin(key, reason)
                            if iteration:
                                # This path cannot be scheduled again until its
                                # workflow and all descendants have returned.
                                self._iterations[key] = iteration
                            if reason:
                                # A skipped node satisfies the round barrier but
                                # never supplies a value to a child or a join.
                                completed[key] = None
                                self._record("skipped", child, [key], **{reason: True})
                                continue
                        try:
                            bound = (
                                self.debug.get("inputs", {})
                                if key == start
                                else _map(
                                    node.get("bindings", {}),
                                    inputs,
                                    completed,
                                    child["input_schema"],
                                )
                            )
                        except RunnerError as error:
                            self._failure(child, path + [key], error)
                            raise
                        args = (
                            child,
                            bound,
                            path + [key],
                            None if parallel else spec["uuid"],
                            node.get("confirm_required", False),
                        )
                        if pool:
                            future = pool.submit(self._run_node, *args, directory=work)
                            running[future] = key
                        else:
                            completed[key] = self._run_node(*args, directory=directory)
                    if running:
                        finished, _ = wait(running, timeout=0.2, return_when=FIRST_COMPLETED)
                        for future in finished:
                            key = running.pop(future)
                            completed[key] = future.result()
                            self._check_loop_exit(rounds.nodes[key], completed[key])
                            if not self._loop_exited:
                                rounds.finish(key, completed[key])
                    elif not ready and rounds and rounds.due:
                        self._cancel.wait(max(0, min(rounds.due.values()) - time.monotonic()))
                        continue
                    # A round can also finish entirely with skipped consumers.
                    if rounds:
                        self._gate()
                        if self._loop_exited:
                            # Drain dispatched workflows, skip pending work on
                            # every branch and ignore all outstanding timers.
                            rounds.due.clear()
                            continue
                        for key, flags in rounds.advance(todo, completed):
                            self._gate()
                            node = todo[key]
                            child = self._specs[node["uuid"], node["version"]]
                            self._record("loop_wait", child, [key], **flags)
            except BaseException:
                # Release paused siblings before the executor waits for their exit.
                if pool:
                    self.cancel()
                raise
        self._gate()
        bindings = spec.get("outputs", {})
        schema = spec["output_schema"]
        if rounds:
            # A closing workflow can publish some fields and leave others empty.
            omitted = {name for name, binding in bindings.items() if rounds.omit_output(binding, completed)}
            if omitted:
                bindings = {k: v for k, v in bindings.items() if k not in omitted}
                schema = dict(schema, required=[k for k in schema.get("required", []) if k not in omitted])
        result = _map(bindings, inputs, completed, schema)
        if rounds and not _has_data(result) and (rounds.skipped or rounds.end_sources or any(
            not _has_data(completed[k]) for k in rounds.labels
        )):
            self._no_output = True
        return _validate(dict(spec, output_schema=schema), "output", result)

    def _worker(self, spec, inputs, path, workflow, attempt, directory=None):
        # An operator can leave a confirmation dialog open for a long time.
        # Recheck save destinations after approval, before starting the script.
        check_files(spec["input_schema"], inputs, on_save=_require_new_file)
        _, project = _script_view(spec["input_schema"])
        if project:
            inputs = project(inputs)
        # The generated directory is never derived from node IDs or other user inputs.
        temp = Path(tempfile.mkdtemp(prefix="step-", dir=directory or self._work))
        (temp / "main.py").write_text(spec["code"], encoding="utf-8")
        output = Path(os.getenv("WF_OUTPUT_DIR") or self.workspace / "outputs")
        if "file_write" in spec.get("capabilities", []):
            try:
                if not output.is_absolute() or output.is_symlink() or output.is_junction():
                    raise RunnerError("PERMISSION_DENIED", "输出目录应为本机绝对路径，不能使用链接")
                output.mkdir(mode=0o700, parents=True, exist_ok=True)
            except OSError:
                raise RunnerError("PERMISSION_DENIED", "无法创建脚本输出目录，请修改本机配置") from None
        context = {
            "execution_id": self.last_execution_id,
            "node_id": path[-1] if path else "root",
            "node_path": path,
            **self._round(path),
            "step_uuid": spec["uuid"],
            "step_version": spec["version"],
            "assistant_id": self._assistant,
            "workflow_id": workflow,
            "variables": {},
            "attempt": attempt,
            "started_at": _now(),
            "timezone": str(datetime.now().astimezone().tzinfo),
            "language": "zh-CN",
            "platform": self._platform,
            "workspace_dir": str(self._work),
            "output_dir": str(output),
            "temp_dir": str(temp),
        }
        if self._resident == (spec["uuid"], spec["version"]):
            context["long_running"] = True
        raw = _strict_json(
            {
                "inputs": inputs,
                "context": context,
            }
        )
        env = {k: v for k, v in os.environ.items() if k.upper() in _ENV_KEYS}
        python = venv_python(self._venv)
        env["VIRTUAL_ENV"] = str(self._venv)
        env["PATH"] = os.pathsep.join([str(python.parent), env.get("PATH", os.defpath)])
        self._gate()
        with subprocess.Popen(
            [str(python), "-I", "-B", str(_WORKER)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            cwd=temp,
            env=env,
            start_new_session=(os.name == "posix"),
        ) as proc:
            data = self._communicate(proc, raw, spec, context, temp)
            try:
                envelope = json.loads(data)
            except (ValueError, UnicodeDecodeError):
                raise RunnerError("EXECUTION_ERROR") from None
            if proc.returncode or not isinstance(envelope, dict):
                raise RunnerError("EXECUTION_ERROR")
            if "error" in envelope:
                error = RunnerError(envelope["error"])
                if type(envelope.get("script_line")) is int:
                    error.script_line = envelope["script_line"]
                raise error
            return envelope["outputs"]

    def _communicate(self, proc, raw, spec, context, temp):
        # One communicate() call owns all three pipes. Re-entering it after
        # timeouts can lose pending stdin or race reader threads on Windows.
        done = Future()

        def exchange():
            try:
                done.set_result(proc.communicate(raw)[0])
            except BaseException as error:
                done.set_exception(error)

        io = threading.Thread(target=exchange, daemon=True)
        started = time.monotonic()
        listener = context.get("long_running", False)
        deadline = None if listener else started + spec.get("timeout_seconds", 60)
        heartbeat = started + _HEARTBEAT_SECONDS
        try:
            with resident_tree(proc) if self._background else nullcontext():
                io.start()
                while not done.done():
                    if self._cancel.is_set():
                        if listener:
                            try:
                                (temp / ".stop-requested").touch(exist_ok=False)
                            except OSError:
                                pass
                            else:
                                wait([done], timeout=_STOP_GRACE_SECONDS)
                        raise RunnerError("USER_CANCELLED")
                    now = time.monotonic()
                    if deadline is not None and now >= deadline:
                        raise RunnerError("TIMEOUT")
                    if self._background and self.on_event and now >= heartbeat:
                        # Live status only. A long-lived worker must not grow
                        # the journal indefinitely or emit any message data.
                        heartbeat = now + _HEARTBEAT_SECONDS
                        with self._journal_lock:
                            self.on_event({
                                "execution_id": self.last_execution_id,
                                "status": "heartbeat", "at": _now(),
                                "node_path": context["node_path"],
                                **self._round(context["node_path"]),
                                "name": spec.get("name", spec["uuid"]),
                                "uuid": spec["uuid"], "version": spec["version"],
                                "duration_ms": round((now - started) * 1000),
                            })
                    wait([done], timeout=min(0.15, deadline - now) if deadline else 0.15)
                self._gate()
                return done.result()
        except BaseException:
            if not self._background:
                terminate(proc)
            raise
        finally:
            if io.ident is not None:
                io.join()
