"""Local OpenCode stdio relay. Runs with the desktop Python, no site-packages."""

import http.client
import json
import os
from pathlib import Path
import stat
import sys
import threading

MAX_REQUEST = 4 * 1024 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
OUTPUT = threading.Lock()
VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
OFFLINE = "请打开工作流平台桌面端并登录。连接恢复后可发起新请求。"
DISABLED = "工作流平台的 OpenCode 接入已停用。"


def emit(message):
    with OUTPUT:
        try:
            sys.stdout.buffer.write(message + b"\n")
            sys.stdout.buffer.flush()
        except OSError:
            pass  # The MCP client has already disconnected.


def fail(request_id, code, message):
    response = dict(jsonrpc="2.0", id=request_id, error=dict(code=code, message=message))
    emit(json.dumps(response, ensure_ascii=True).encode("ascii"))


def reply(request_id, result):
    body = json.dumps(dict(jsonrpc="2.0", id=request_id, result=result)).encode("ascii")
    if len(body) > MAX_RESPONSE:
        return fail(request_id, -32603, "结果超过 8 MiB。")
    emit(body)


def private_json(path, limit):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError()
    with path.open("rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError()
        if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError()
        content = source.read(limit + 1)
        if len(content) > limit:
            raise ValueError()
        return json.loads(content)


def lease(path):
    if path.name == "connection.json" and os.path.lexists(path.with_name("disabled")):
        raise ValueError()
    data = private_json(path, 1024)
    port, token = data["port"], data["token"]
    if type(port) is not int or not 0 < port <= 65535:
        raise ValueError()
    if not isinstance(token, str) or len(token) != 64 or token.strip("0123456789abcdef"):
        raise ValueError()
    return port, token


class Connection:
    """One HTTP session, permanently pinned to the desktop that issued it."""

    def __init__(self, path, endpoint):
        self.path = path
        self.endpoint = endpoint
        self.port, self.token = endpoint
        self.headers = {
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }

    def send(self, message, payload, *, cleanup=False, handshake=False, sent=None):
        if lease(self.path) != self.endpoint:
            raise ValueError()
        # HTTPConnection never follows redirects or reads proxy settings.
        timeout = 3610 if message.get("method") == "tools/call" else 3
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request("DELETE" if cleanup else "POST", "/mcp", payload, self.headers)
            if sent is not None:
                sent.set()
            response = conn.getresponse()
            if cleanup or response.status == 202:
                return
            if response.status != 200:
                raise ValueError()
            body = response.read(MAX_RESPONSE + 1)
            if len(body) > MAX_RESPONSE or self.token.encode() in body or lease(self.path) != self.endpoint:
                raise ValueError()
            value = json.loads(body)
            if value.get("jsonrpc") != "2.0" or value.get("id") != message.get("id"):
                raise ValueError()
            if message["method"] == "initialize" and "result" in value:
                session = response.getheader("Mcp-Session-Id")
                if not session:
                    raise ValueError()
                self.headers["Mcp-Session-Id"] = session
                self.headers["MCP-Protocol-Version"] = value["result"]["protocolVersion"]
            if not handshake:
                emit(body)
        finally:
            conn.close()

    def initialize(self, version):
        # Only protocol metadata crosses this boundary, never a previous tool call.
        init = dict(jsonrpc="2.0", id=0, method="initialize", params=dict(
            protocolVersion=version, capabilities={}, clientInfo=dict(name="workflowstudio-stdio", version="1.0.0")
        ))
        self.send(init, json.dumps(init).encode(), handshake=True)
        if self.headers.get("MCP-Protocol-Version") != version:
            raise ValueError()
        ready = dict(jsonrpc="2.0", method="notifications/initialized")
        self.send(ready, json.dumps(ready).encode(), handshake=True)

    def forward(self, message, payload, sent=None):
        try:
            self.send(message, payload, sent=sent)
        except Exception:
            if "id" in message:
                request_id = message["id"]
                if self.token in str(request_id):
                    request_id = None
                fail(request_id, -32001, "桌面连接已变化或请求中断。请先核对本机操作记录，避免重复执行。")


class Relay:
    def __init__(self, path):
        self.path = path
        self.persistent = path.name == "connection.json"
        # Old session.json commands must never adopt another login's credentials.
        self.connection = None if self.persistent else Connection(path, lease(path))
        self.version = None
        self.pending = {}
        self.lock = threading.Lock()

    def desktop(self):
        # The stdin thread alone establishes sessions. Workers retain their own
        # connection even if a subsequent request observes a desktop restart.
        endpoint = lease(self.path)
        if not self.connection or self.connection.endpoint != endpoint:
            connection = Connection(self.path, endpoint)
            connection.initialize(self.version)
            self.connection = connection
        return self.connection

    def invoke(self, connection, message, payload, sent):
        try:
            connection.forward(message, payload, sent)
        finally:
            with self.lock:
                del self.pending[message["id"]]
            sent.set()

    def dispatch(self, message, payload):
        method, params = message["method"], message.get("params", {})
        if "id" not in message:
            if method == "notifications/cancelled" and isinstance(params, dict):
                target = params.get("requestId")
                if type(target) in (str, int):
                    with self.lock:
                        pending = self.pending.get(target)
                    if pending:
                        # A cancellation can immediately follow its request on stdin.
                        connection, sent = pending
                        if sent.wait(timeout=3):
                            connection.forward(message, payload)
            elif not self.persistent:
                self.connection.forward(message, payload)
            return
        rid = message["id"]
        if type(rid) not in (str, int) or isinstance(rid, int) and abs(rid) > 2**53 - 1:
            return fail(None, -32600, "无效请求编号。")
        if not isinstance(params, dict):
            return fail(rid, -32602, "参数必须为对象。")
        if self.persistent:
            if os.path.lexists(self.path.with_name("disabled")):
                return fail(rid, -32001, DISABLED)
            if method == "initialize":
                version = params.get("protocolVersion")
                if self.version or not isinstance(version, str):
                    return fail(rid, -32602, "初始化请求缺少版本或已初始化。")
                self.version = version if version in VERSIONS else VERSIONS[0]
                return reply(rid, dict(
                    protocolVersion=self.version, capabilities=dict(tools=dict(listChanged=False)),
                    serverInfo=dict(name="workflowstudio", version="1.0.0"),
                ))
            if method == "ping":
                return reply(rid, {})
            if self.version is None:
                return fail(rid, -32002, "请先初始化 MCP 连接。")
            if method == "tools/list":
                try:
                    tools = private_json(self.path.with_name("tools.json"), MAX_RESPONSE)["tools"]
                    if not isinstance(tools, list):
                        raise ValueError()
                    return reply(rid, dict(tools=tools))
                except Exception:
                    return fail(rid, -32001, OFFLINE)
            if method != "tools/call":
                return fail(rid, -32601, "不支持此 MCP 方法。")
        elif method != "tools/call":
            return self.connection.forward(message, payload)

        with self.lock:
            if rid in self.pending:
                return fail(rid, -32600, "请求编号正在使用。")
            if len(self.pending) >= 8:
                return fail(rid, -32000, "本机请求过多，请等待当前操作完成。")
        try:
            connection = self.desktop() if self.persistent else self.connection
        except Exception:
            # No tool payload was sent. Return an MCP tool error without ending
            # stdio or queueing the request for a future account.
            error = dict(code="DESKTOP_UNAVAILABLE", message=OFFLINE)
            return reply(rid, dict(
                isError=True, structuredContent=error,
                content=[dict(type="text", text=json.dumps(error, ensure_ascii=False))],
            ))
        sent = threading.Event()
        with self.lock:
            self.pending[rid] = connection, sent
        threading.Thread(
            target=self.invoke, args=(connection, message, payload, sent), daemon=True
        ).start()

    def run(self):
        stream = sys.stdin.buffer
        try:
            while line := stream.readline(MAX_REQUEST + 2):
                if len(line.rstrip(b"\r\n")) > MAX_REQUEST:
                    while line and not line.endswith(b"\n"):
                        line = stream.readline(MAX_REQUEST + 2)
                    fail(None, -32600, "请求超过 4 MiB。")
                    continue
                payload = line.rstrip(b"\r\n")
                try:
                    message = json.loads(payload.decode("utf-8"))
                except (ValueError, RecursionError):
                    fail(None, -32700, "无法解析 JSON。")
                    continue
                if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
                        or not isinstance(message.get("method"), str)):
                    fail(None, -32600, "需要 JSON-RPC 请求对象。")
                    continue
                self.dispatch(message, payload)
        finally:
            if self.connection and "Mcp-Session-Id" in self.connection.headers:
                try:
                    self.connection.send({}, b"", cleanup=True)
                except Exception:
                    pass


if __name__ == "__main__":
    try:
        Relay(Path(sys.argv[1])).run()
    except Exception:
        sys.exit("请打开工作流平台桌面端并检查 OpenCode 接入设置。")
