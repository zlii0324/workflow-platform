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
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import nullcontext
from datetime import datetime
from importlib import metadata
from pathlib import Path

from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from referencing import Registry

_WORKER = Path(__file__).resolve().with_name("worker.py")
_DESKTOP = threading.Lock()
_PROMPT = threading.Lock()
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
    return deps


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
    for package in spec.get("dependencies", []):
        try:
            version = metadata.version(package["name"])
        except metadata.PackageNotFoundError:
            raise RunnerError("DEPENDENCY_MISSING", package["name"]) from None
        if version != package["version"]:
            raise RunnerError("DEPENDENCY_CONFLICT", package["name"])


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
    return value


def _terminate(proc):
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        proc.kill()
    proc.wait()


class Runner:
    """One active execution per instance. Use a new instance for concurrent runs."""

    def __init__(self, workspace: Path, resolve, confirm=None, on_event=None):
        self.workspace = Path(workspace).resolve()
        self.resolve = resolve
        self.confirm = confirm
        self.on_event = on_event
        self._cancel = threading.Event()
        self._open = threading.Event()
        self._busy = threading.Lock()
        self._journal_lock = threading.Lock()
        self.last_execution_id = None

    def cancel(self):
        self._cancel.set()
        self._open.set()

    def pause(self):
        self._open.clear()

    def resume(self):
        self._open.set()

    def _gate(self):
        self._open.wait()
        if self._cancel.is_set():
            raise RunnerError("USER_CANCELLED")

    def _record(self, status, spec, path, **details):
        # Use a whitelist. No user values, filenames, tracebacks, environment, or logs.
        event = {
            "execution_id": self.last_execution_id,
            "status": status,
            "at": _now(),
            "node_path": path,
            "uuid": spec["uuid"],
            "version": spec["version"],
            **details,
        }
        with self._journal_lock:
            self._journal.write(_strict_json(event) + b"\n")
            self._journal.flush()
            if self.on_event:
                self.on_event({**event, "name": spec.get("name", spec["uuid"])})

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
        _predecessors(spec)
        for node in spec["nodes"]:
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

    def run(self, root: dict, inputs: dict) -> dict:
        if not self._busy.acquire(blocking=False):
            raise RunnerError("RUNNER_BUSY")
        try:
            self._cancel.clear()
            self._open.set()
            self.last_execution_id = uuid.uuid4().hex
            self._platform = {"darwin": "macos", "win32": "windows"}.get(
                sys.platform, sys.platform
            )
            self._specs = {}
            spec = copy.deepcopy(root)
            self._assistant = spec["uuid"] if spec["kind"] == "assistant" else None
            for name in ("logs", "temp"):
                directory = self.workspace / name
                if directory.is_symlink():
                    raise RunnerError("PERMISSION_DENIED", "运行目录不能是软链接")
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            journal = self.workspace / "logs" / (self.last_execution_id + ".jsonl")
            with (
                journal.open("xb") as self._journal,
                tempfile.TemporaryDirectory(
                    dir=self.workspace / "temp", prefix="run-"
                ) as work,
            ):
                self._work = Path(work)
                self._record("preparing", spec, [])
                try:
                    self._freeze(
                        spec
                    )  # no child process until all references have resolved
                    result = self._run_node(spec, inputs, [], None, False)
                except RunnerError as error:
                    status = {"USER_CANCELLED": "cancelled", "TIMEOUT": "timeout"}.get(
                        error.code, "failed"
                    )
                    self._record(status, spec, [], error_code=error.code)
                    raise
                self._record("success", spec, [])
                return result
        except (SchemaError, KeyError, ValueError, TypeError, AttributeError):
            raise RunnerError("STEP_FORMAT_ERROR") from None
        finally:
            self._specs = {}
            self._busy.release()

    def _run_node(self, spec, raw, path, workflow, require_confirmation):
        self._gate()
        inputs = _validate(spec, "input", raw)
        if (
            require_confirmation
            or spec.get("confirm_required")
            or spec.get("origin") in ("generated", "imported")
        ):
            with _PROMPT:
                self._gate()
                self._record("waiting", spec, path)
                if (
                    self.confirm is None
                    or self.confirm(copy.deepcopy(spec), copy.deepcopy(inputs))
                    is not True
                ):
                    raise RunnerError("USER_CANCELLED")
        kind = spec["kind"]
        if kind != "step":
            return _validate(spec, "output", self._graph(spec, inputs, path))
        lock = (
            _DESKTOP
            if "desktop_control" in spec.get("capabilities", [])
            else nullcontext()
        )
        with lock:
            retries = spec.get("max_retries", 0) if spec.get("idempotent") else 0
            for attempt in range(1, retries + 2):
                self._gate()
                start = time.monotonic()
                self._record("running", spec, path, attempt=attempt)
                try:
                    data = self._worker(spec, inputs, path, workflow, attempt)
                    outputs = _validate(spec, "output", data)
                except RunnerError as err:
                    self._record(
                        "step_failed",
                        spec,
                        path,
                        attempt=attempt,
                        error_code=err.code,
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
                        attempt=attempt,
                        duration_ms=round((time.monotonic() - start) * 1000),
                    )
                    return outputs

    def _graph(self, spec, inputs, path):
        dependencies = _predecessors(spec)
        todo = {n["id"]: n for n in spec["nodes"]}
        completed = {}
        parallel = spec["kind"] == "assistant"
        running = {}
        # Execute strict workflows in-order. Only the assistant level creates threads.
        with ThreadPoolExecutor(max_workers=5) if parallel else nullcontext() as pool:
            while todo or running:
                self._gate()
                ready = [key for key in todo if dependencies[key] <= completed.keys()]
                for key in ready:
                    if len(running) >= 5:
                        break
                    node = todo.pop(key)
                    child = self._specs[node["uuid"], node["version"]]
                    bound = _map(
                        node.get("bindings", {}),
                        inputs,
                        completed,
                        child["input_schema"],
                    )
                    args = (
                        child,
                        bound,
                        path + [key],
                        None if parallel else spec["uuid"],
                        node.get("confirm_required", False),
                    )
                    if pool:
                        running[pool.submit(self._run_node, *args)] = key
                    else:
                        completed[key] = self._run_node(*args)
                if running:
                    finished, _ = wait(running, return_when=FIRST_COMPLETED)
                    for future in finished:
                        completed[running.pop(future)] = future.result()
        return _map(spec.get("outputs", {}), inputs, completed, spec["output_schema"])

    def _worker(self, spec, inputs, path, workflow, attempt):
        # The generated directory is never derived from node IDs or other user inputs.
        temp = Path(tempfile.mkdtemp(prefix="step-", dir=self._work))
        (temp / "main.py").write_text(spec["code"], encoding="utf-8")
        context = {
            "execution_id": self.last_execution_id,
            "node_id": path[-1] if path else "root",
            "node_path": path,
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
            "temp_dir": str(temp),
        }
        raw = _strict_json({"inputs": inputs, "context": context})
        env = {k: v for k, v in os.environ.items() if k.upper() in _ENV_KEYS}
        deadline = time.monotonic() + spec.get("timeout_seconds", 60)
        with subprocess.Popen(
            [sys.executable, "-I", "-B", str(_WORKER)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            cwd=temp,
            env=env,
            start_new_session=(os.name == "posix"),
        ) as proc:
            try:
                while True:
                    if self._cancel.is_set():
                        raise RunnerError("USER_CANCELLED")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise RunnerError("TIMEOUT")
                    try:
                        data, _ = proc.communicate(raw, timeout=min(0.15, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        raw = None
            except BaseException:
                _terminate(proc)
                raise
            try:
                envelope = json.loads(data)
            except (ValueError, UnicodeDecodeError):
                raise RunnerError("EXECUTION_ERROR") from None
            if proc.returncode or not isinstance(envelope, dict):
                raise RunnerError("EXECUTION_ERROR")
            if "error" in envelope:
                raise RunnerError(envelope["error"])
            return envelope["outputs"]
