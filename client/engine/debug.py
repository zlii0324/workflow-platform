"""In-memory controls and redacted, bounded previews for an interactive run."""

import json
import re
import threading
import time
from queue import Queue

from shared.protocol import file_format


class Control:
    def __init__(self, paused=False):
        self.cancelled = threading.Event()
        self.condition = threading.Condition()
        self.paused = paused
        self.permits = 0
        self.confirmations = Queue()

    def command(self, name):
        with self.condition:
            if name == "cancel":
                self.cancelled.set()
                self.confirmations.put(False)
            elif name in ("resume", "pause", "step"):
                self.paused = name != "resume"
                self.permits = int(name == "step")
            else:
                return
            self.condition.notify_all()

    def enter(self, waiting):
        with self.condition:
            reported = False
            while self.paused and not self.cancelled.is_set():
                if self.permits:
                    self.permits -= 1
                    return
                if not reported:
                    reported = True
                    waiting()
                self.condition.wait()

    def listen(self, stream):
        try:
            for line in stream:
                message = json.loads(line)
                if "control" in message:
                    self.command(message["control"])
                elif "accepted" in message:
                    self.confirmations.put(message["accepted"] is True)
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        finally:
            self.command("cancel")


_PRIVATE = re.compile(
    r"pass(word|wd)?|secret|credential|token|api.?key|authorization|cookie|密码|密钥",
    re.I,
)


def preview(data, schema, depth=0):
    if not isinstance(schema, dict):
        return "••••"
    ui = schema.get("x-ui")
    if (
        schema.get("x-sensitive")
        or file_format(schema)
        or schema.get("writeOnly")
        or schema.get("x-data-type") == "secret"
        or (isinstance(ui, dict) and ui.get("widget") in ("password", "credential"))
    ):
        return "••••"
    if depth >= 5:
        return "…"
    if isinstance(data, list):
        return [preview(v, schema.get("items", {}), depth + 1) for v in data[:15]]
    if isinstance(data, dict):
        props = schema.get("properties", {})
        return {
            k: (
                "••••"
                if _PRIVATE.search(k) or k not in props
                else preview(v, props[k], depth + 1)
            )
            for k, v in list(data.items())[:40]
        }
    return data[:500] + "…" if isinstance(data, str) and len(data) > 500 else data


def trim_logs(directory):
    size, cutoff = 0, time.time() - 30 * 86400
    try:
        files = [
            f
            for f in directory.glob("*.jsonl")
            if re.fullmatch(r"[0-9a-f]{32}", f.stem) and not f.is_symlink()
        ]
        for file in sorted(files, key=lambda f: f.stat().st_mtime, reverse=True):
            info = file.stat()
            size += info.st_size
            if info.st_mtime < cutoff or size > 500 * 1024**2:
                file.unlink(missing_ok=True)
    except OSError:
        # Maintenance must not interrupt an execution in another process.
        pass


def history(directory, version):
    """Read only metadata for this account and the exact resource version."""
    result = []
    if not directory.is_dir() or directory.is_symlink():
        return result
    fields = (
        "status",
        "node_path",
        "at",
        "uuid",
        "version",
        "duration_ms",
        "attempt",
        "error_code",
        "script_line",
        "input_count",
        "output_count",
    )
    files = [
        p
        for p in directory.glob("*.jsonl")
        if re.fullmatch("[0-9a-f]{32}", p.stem) and not p.is_symlink()
    ]
    for file in sorted(files, key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            with file.open("rb") as stream:
                first = json.loads(stream.readline(65536))
                if (first["uuid"], first["version"]) != version:
                    continue
                latest = {}
                for line in stream:
                    event = json.loads(line)
                    path = tuple(event["node_path"])
                    latest.setdefault(path, {}).update(
                        {k: event[k] for k in fields if k in event}
                    )
                result.append(
                    {
                        "id": file.stem,
                        "at": first["at"],
                        "events": list(latest.values()),
                    }
                )
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if len(result) >= 10:
            break
    return result
