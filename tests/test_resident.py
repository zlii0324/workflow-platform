"""Background assistant lifecycle using real local IPC, workers and synthetic events."""

import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

import psutil

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.debug import Control, open_journal, trim_logs
from client.engine.runner import RunnerError

LISTENER = '''def execute(inputs, context):
    from pathlib import Path
    import os, time
    assert context["long_running"] is True
    out = Path(context["output_dir"])
    (out / "ready").write_text(str(os.getpid()))
    while not context["stop_requested"]():
        if (out / "incoming").exists() and not (out / "processed").exists():
            (out / "processed").write_text((out / "incoming").read_text().upper())
        time.sleep(.02)
    (out / "stopped").touch()
    return {"result": inputs["text"]}
'''

HANG = '''def execute(inputs, context):
    from pathlib import Path
    import os, subprocess, sys, time
    out = Path(context["output_dir"])
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    (out / "ready").write_text(str(os.getpid()) + " " + str(child.pid))
    time.sleep(30)
'''


def ref(resource):
    return dict(uuid=resource["uuid"], version=resource["version"])


def until(condition, seconds=5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.02)
    raise AssertionError("local worker did not reach expected state")


class ResidentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.app = Local(self.home)
        self.addCleanup(self.app.db.engine.dispose)
        self.out = self.home / "outputs"
        self.start, self.listener, self.flow, self.assistant = examples()
        self.listener.update(code=LISTENER, timeout_seconds=1, capabilities=["file_write"])
        self.request = dict(
            action="run", **ref(self.assistant), inputs={"text": "private-message"},
            confirmed=True, interactive=True, resident=ref(self.listener),
        )
        self.events = []

    def save(self):
        for spec in (self.start, self.listener, self.flow, self.assistant):
            self.app.action(dict(action="save", spec=spec))

    def action(self, confirm=lambda _s: True, **options):
        return self.app.action(
            dict(self.request, _control=Control(), _on_event=self.events.append, **options),
            confirm=confirm,
        )

    def launch(self):
        self.save()
        env = {k: v for k, v in os.environ.items() if not k.startswith("WF_")}
        env.update(WF_CLIENT_HOME=str(self.home), PYTHON_DOTENV_DISABLED="1")
        self.proc = proc = subprocess.Popen(
            [sys.executable, "-E", "-s", "-B", "-X", "utf8", "-m", "client.engine.cli", "ipc"],
            cwd=Path(__file__).resolve().parents[1], env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        replies = Queue()

        def consume():
            for line in proc.stdout:
                message = json.loads(line)
                self.events.append(message)
                replies.put(message)

        thread = threading.Thread(target=consume, daemon=True)
        thread.start()

        def cleanup():
            if not proc.stdin.closed:
                proc.stdin.close()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            thread.join(timeout=2)
            proc.stdout.close()

        self.addCleanup(cleanup)
        self.send(self.request)
        while True:
            event = replies.get(timeout=10)
            self.assertNotIn("ok", event, event)
            if event["event"] == "confirm":
                self.assertEqual(ref(event), ref(self.listener))
                return

    def send(self, message):
        self.proc.stdin.write(json.dumps(message).encode() + b"\n")
        self.proc.stdin.flush()

    def result(self):
        self.assertEqual(self.proc.wait(timeout=8), 0)
        until(lambda: "ok" in self.events[-1])
        self.assertFalse(self.events[-1]["ok"])
        self.assertIn("USER_CANCELLED", self.events[-1]["error"])
        self.assertNotIn("private-message", json.dumps(self.events))
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_real_event_past_deadline_then_graceful_stop(self):
        self.launch()
        self.send({"accepted": True})
        until((self.out / "ready").exists)
        time.sleep(1.2)
        self.assertIsNone(self.proc.poll())
        # The listener consumes this event once. Publish only after writing,
        # so another process cannot observe an empty, newly opened file.
        pending = self.out / "incoming.tmp"
        pending.write_text("new message")
        pending.replace(self.out / "incoming")
        until(lambda: (self.out / "processed").exists() and
              (self.out / "processed").read_text() == "NEW MESSAGE")
        self.send({"control": "cancel"})
        self.result()
        self.assertTrue((self.out / "stopped").exists())
        for journal in (self.home / "logs").glob("*.jsonl"):
            self.assertNotIn("private-message", journal.read_text(encoding="utf8"))

    def test_ipc_eof_during_confirmation(self):
        self.launch()
        self.proc.stdin.close()
        self.result()
        self.assertFalse((self.out / "ready").exists())

    def test_ipc_eof_terminates_uncooperative_tree(self):
        self.listener.update(code=HANG, capabilities=["file_write", "subprocess"])
        self.launch()
        self.send({"accepted": True})
        ready = self.out / "ready"
        until(lambda: ready.exists() and bool(ready.read_text()))
        pids = [int(p) for p in ready.read_text().split()]
        self.assertEqual(len(pids), 2)
        self.proc.stdin.close()
        self.result()

        def stopped():
            for pid in pids:
                try:
                    if psutil.Process(pid).status() != psutil.STATUS_ZOMBIE:
                        return False
                except psutil.NoSuchProcess:
                    pass
            return True

        until(stopped)

    def test_only_explicit_listener_has_unlimited_time(self):
        self.start.update(code='def execute(inputs, context):\n    import time\n'
                               '    assert "long_running" not in context\n'
                               '    time.sleep(3)\n    return {"result": inputs["text"]}',
                          timeout_seconds=1)
        self.save()
        with self.assertRaisesRegex(RunnerError, "TIMEOUT"):
            self.action()
        self.assertFalse((self.out / "ready").exists())

    def test_foreground_timeout_remains_enforced(self):
        self.listener["code"] = ('def execute(inputs, context):\n    import time\n'
                                 '    assert "long_running" not in context\n'
                                 '    time.sleep(3)\n    return {"result": inputs["text"]}')
        self.save()
        self.request.pop("resident")
        with self.assertRaisesRegex(RunnerError, "TIMEOUT"):
            self.action()

    def test_regular_run_and_background_metadata_only(self):
        self.listener["code"] = ('def execute(inputs, context):\n    import time\n'
                                 '    time.sleep(.35)\n    return {"result": inputs["text"].upper()}')
        self.save()
        with patch("client.engine.runner._HEARTBEAT_SECONDS", .05):
            self.assertEqual(self.action(), {})
        self.assertTrue(any(e["status"] == "heartbeat" for e in self.events))
        self.assertTrue(all("inputs" not in e and "outputs" not in e for e in self.events))
        log, = (self.home / "logs").glob("*.jsonl")
        self.assertNotIn("heartbeat", log.read_text(encoding="utf8"))
        self.request.pop("resident")
        self.assertEqual(self.action(), {"result": "PRIVATE-MESSAGE"})

    def test_invalid_mode_and_unrelated_or_imported_step(self):
        self.save()
        other = dict(self.start, uuid=str(uuid4()), name="未引用的步骤")
        self.app.action(dict(action="save", spec=other))
        for options in (
            ref(self.flow), ref(self.listener), {"resident": ref(other)},
            {"resident": ref(self.flow)}, {"resident": dict(ref(self.listener),version="2.0.0")},
            {"confirmed": False}, {"interactive": False}, {"debug": {}}, {"remote": {}},
            {"draft": self.assistant}, {"connection": {}}, {"resident": None},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.action(**options)
        with self.assertRaisesRegex(RunnerError, "USER_CANCELLED"):
            self.action(confirm=lambda _s: False)
        self.assertFalse((self.out / "ready").exists())
        with self.app.db.session(write=True) as session:
            repo = self.app.db.resources(session)
            version = repo.version_id(self.listener["uuid"], self.listener["version"])
            origin = session.get(self.app.db.tables["t_local_origin"], version)
            origin.origin_kind = "imported"
            origin.publisher_uuid = str(uuid4())
            origin.manifest_hash = "0" * 64
        with self.assertRaisesRegex(ValueError, "导入版本"):
            self.action()

    def test_forbid_foreground_devices_in_entire_graph(self):
        self.start["capabilities"] = ["clipboard"]
        self.save()
        with self.assertRaisesRegex(ValueError, "剪贴板"):
            self.action()
        self.assertEqual(self.events, [])

    def test_no_listener_restart_on_connection_error(self):
        self.listener.update(code="def execute(inputs, context):\n    raise ConnectionRefusedError()",
                             idempotent=True, max_retries=1, retry_interval_seconds=0)
        self.save()
        with self.assertRaisesRegex(RunnerError, "CONNECTION_REFUSED"):
            self.action()
        attempts = [e for e in self.events if e.get("status") == "running"
                    and e.get("uuid") == self.listener["uuid"]]
        self.assertEqual(len(attempts), 1)

    def test_parallel_failure_stops_running_listener(self):
        failure = dict(self.start, uuid=str(uuid4()), name="并行任务", timeout_seconds=3)
        failure["code"] = '''def execute(inputs, context):
    from pathlib import Path
    import time
    while not (Path(context["output_dir"]) / "ready").exists():
        time.sleep(.02)
    raise RuntimeError("synthetic")
'''
        sibling = dict(
            self.flow, uuid=str(uuid4()), name="并行流程",
            nodes=[dict(self.flow["nodes"][0], **ref(failure))],
            outputs={"result": {"source": "node", "node": "trim", "path": "/result"}},
        )
        self.app.action(dict(action="save", spec=failure))
        self.app.action(dict(action="save", spec=sibling))
        self.assistant["nodes"].append(dict(self.assistant["nodes"][0], id="parallel", **ref(sibling)))
        self.save()
        with patch.dict(os.environ, WF_OUTPUT_DIR=str(self.out)):
            with self.assertRaisesRegex(RunnerError, "EXECUTION_ERROR"):
                self.action()
        self.assertTrue((self.out / "stopped").exists())
        self.assertFalse(list((self.home / "temp").iterdir()))

    def test_trim_skips_active_log(self):
        journal = self.home / ("2" * 32 + ".jsonl")
        with open_journal(journal):
            os.utime(journal, (0, 0))
            trim_logs(self.home)
            self.assertTrue(journal.exists())
        trim_logs(self.home)
        self.assertFalse(journal.exists())
