"""In-memory controls and redacted, bounded previews for an interactive run."""

import json
import os
import re
import threading
import time
from contextlib import contextmanager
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
        reported = False
        while True:
            with self.condition:
                if not self.paused or self.cancelled.is_set():
                    return
                if self.permits:
                    self.permits -= 1
                    return
                if reported:
                    self.condition.wait()
                    continue
            # Publishing can synchronously deliver step/resume/cancel. Recheck
            # state before waiting, without holding the control lock during I/O.
            reported = True
            waiting()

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


@contextmanager
def open_journal(path):
    # Windows prevents deletion of an open journal. POSIX allows unlinking
    # it, so coordinate writers and maintenance across independent runners.
    with path.open("xb") as stream:
        if os.name == "posix":
            import fcntl

            fcntl.flock(stream, fcntl.LOCK_SH)
        yield stream


def _logs(directory):
    files = []
    for file in directory.glob("*.jsonl"):
        if not re.fullmatch("[0-9a-f]{32}", file.stem) or file.is_symlink():
            continue
        try:
            files.append((file, file.stat()))
        except OSError:
            continue
    return sorted(files, key=lambda item: item[1].st_mtime, reverse=True)


def trim_logs(directory):
    size, cutoff = 0, time.time() - 30 * 86400
    for file, info in _logs(directory):
        size += info.st_size
        if info.st_mtime >= cutoff and size <= 500 * 1024**2:
            continue
        try:
            if os.name == "posix":
                import fcntl

                with file.open("rb") as stream:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    file.unlink(missing_ok=True)
            else:
                file.unlink(missing_ok=True)
        except OSError:
            # A live run or another process's cleanup takes priority.
            continue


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
        "iteration",
        "no_output",
        "condition_unmet",
        "round_ended",
        "loop_exited",
        "error_code",
        "script_line",
        "input_count",
        "output_count",
    )
    for file, _ in _logs(directory):
        try:
            with file.open("rb") as stream:
                first = json.loads(stream.readline(65536))
                if (first["uuid"], first["version"]) != version:
                    continue
                latest = {}
                for line in stream:
                    event = json.loads(line)
                    path = tuple(event["node_path"])
                    # A new round or retry must not inherit a prior result,
                    # duration, script line or error for the same graph path.
                    if (
                        event.get("snapshot")
                        or event["status"] in ("running", "paused", "waiting", "skipped")
                        or latest.get(path, {}).get("iteration") != event.get("iteration")
                    ):
                        latest[path] = {}
                    latest.setdefault(path, {}).update(
                        {k: event[k] for k in fields if k in event}
                    )
                # A skipped workflow has no child events in this round. Hide
                # any stale step snapshots, even after journal compaction.
                latest = {p: e for p, e in latest.items() if len(p) < 2
                          or latest.get(p[:1], {}).get("status") != "skipped"}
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
