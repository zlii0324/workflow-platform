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


def lease(path):
    if path.is_symlink():
        raise ValueError()
    with path.open("rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1024:
            raise ValueError()
        if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError()
        data = json.loads(source.read(1025))
    port, token = data["port"], data["token"]
    if type(port) is not int or not 0 < port <= 65535:
        raise ValueError()
    if not isinstance(token, str) or len(token) != 64 or token.strip("0123456789abcdef"):
        raise ValueError()
    return port, token


class Relay:
    def __init__(self, path):
        self.path = path
        # Never take over a new login's credentials, even at the same path.
        self.port, self.token = lease(path)
        self.headers = {
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        self.slots = threading.BoundedSemaphore(8)

    def send(self, message, payload, *, cleanup=False):
        if lease(self.path) != (self.port, self.token):
            raise ValueError()
        # HTTPConnection never follows redirects or reads proxy settings.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3 if cleanup else 3610)
        try:
            conn.request("DELETE" if cleanup else "POST", "/mcp", payload, self.headers)
            response = conn.getresponse()
            if cleanup or response.status == 202:
                return
            if response.status != 200:
                raise ValueError()
            body = response.read(MAX_RESPONSE + 1)
            if len(body) > MAX_RESPONSE or self.token.encode() in body:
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
            emit(body)
        finally:
            conn.close()

    def forward(self, message, payload, tool=False):
        try:
            self.send(message, payload)
        except Exception:
            if "id" in message:
                fail(message["id"], -32001, "桌面连接已失效或请求中断。请核对本机操作记录，重新启用并连接 MCP。")
        finally:
            if tool:
                self.slots.release()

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
                if not isinstance(message, dict) or not isinstance(message.get("method"), str):
                    fail(None, -32600, "需要 JSON-RPC 请求对象。")
                    continue
                if message["method"] != "tools/call":
                    self.forward(message, payload)
                elif self.slots.acquire(blocking=False):
                    # Keep stdin responsive to ping and notifications/cancelled.
                    threading.Thread(
                        target=self.forward, args=(message, payload, True), daemon=True
                    ).start()
                elif "id" in message:
                    fail(message["id"], -32000, "本机请求过多，请等待当前操作完成。")
        finally:
            if "Mcp-Session-Id" in self.headers:
                try:
                    self.send({}, b"", cleanup=True)
                except Exception:
                    pass


if __name__ == "__main__":
    try:
        Relay(Path(sys.argv[1])).run()
    except Exception:
        sys.exit("请登录工作流平台并启用 OpenCode 接口，然后重新连接 MCP。")
