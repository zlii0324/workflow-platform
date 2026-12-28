"""Exercise the two source distributions outside the checkout."""

import hashlib
import json
import multiprocessing
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = {
    "client": (
        "client/__init__.py",
        "client/engine/*.py",
        "client/demos/*.py",
        "client/migration/*.sql",
    ),
    "server": (
        "server/__init__.py",
        "server/app.py",
        "server/migration/*.sql",
        "server/router/*.html",
        *(
            f"server/{part}/*.py"
            for part in ("database", "repository", "router", "schema", "service")
        ),
    ),
}


def open_together(factory, home, ready, results):
    ready.wait(timeout=20)
    try:
        db = factory(home)
    except ValueError:
        results.put(None)
    else:
        db.engine.dispose()
        results.put(factory.side)


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.home = self.root / "data"

    def invoke(self, side, *args):
        bundle = self.root / side
        for pattern in ("shared/*.py", *SOURCES[side]):
            for source in ROOT.glob(pattern):
                target = bundle / source.relative_to(ROOT)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
        env = {k: v for k, v in os.environ.items() if not k.startswith("WF_")}
        env.update(
            PYTHON_DOTENV_DISABLED="1", PYTHONPATH="", WF_CLIENT_HOME=str(self.home)
        )
        proc = subprocess.run(
            [sys.executable, "-E", "-s", "-B", "-X", "utf8", *args],
            cwd=bundle,
            env=env,
            capture_output=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        return proc.stdout

    def assert_store_protected(self, other, constructor):
        # Include pre-existing scripts as well as the database and identity files.
        # Simulate a store from before the initialization lock was introduced.
        (self.home / ".workflow-init.lock").unlink(missing_ok=True)
        marker = self.home / "steps" / "existing.txt"
        marker.write_bytes(b"existing file")

        def snapshot():
            return {
                p.relative_to(self.home): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in self.home.rglob("*")
                if p.is_file()
            }

        before = snapshot()
        self.invoke(
            other,
            "-c",
            "import sys, unittest\n"
            "home = sys.argv[1]\n"
            f"{constructor}\n"
            "unittest.TestCase().assertRaises(ValueError, open_store, home)\n",
            str(self.home),
        )
        self.assertEqual(snapshot(), before)

    def test_client_without_server(self):
        result = json.loads(self.invoke("client", "-m", "client.engine.cli", "demo"))
        self.assertTrue(result["ok"])
        self.assertEqual(result["data"]["result"], "HELLO 本地工作流")
        self.assertTrue((self.home / "client.db").is_file())
        self.assert_store_protected(
            "server",
            "from server.app import create_app\n"
            "def open_store(home): return create_app(home=home, password='test-password')",
        )

        reopened = json.loads(self.invoke("client", "-m", "client.engine.cli", "list"))
        self.assertTrue(reopened["ok"] and reopened["data"])

    def test_server_without_client(self):
        health = (
            "import json, sys\n"
            "from server.app import create_app\n"
            "app = create_app(home=sys.argv[1], password='test-password')\n"
            "reply = app.test_client().get('/api/health')\n"
            "print(json.dumps([reply.status_code, reply.get_json()['status']]))\n"
            "app.db.engine.dispose()\n"
        )

        def check_health():
            response = self.invoke("server", "-c", health, str(self.home))
            self.assertEqual(json.loads(response), [200, "ok"])

        check_health()
        self.assertTrue((self.home / "server.db").is_file())
        self.assert_store_protected(
            "client", "from client.engine.cli import Local as open_store"
        )
        check_health()

    def test_simultaneous_first_opens(self):
        from client.engine.storage import ClientDatabase
        from server.database.models import ServerDatabase

        ctx = multiprocessing.get_context("spawn")
        for first, second in (
            (ClientDatabase, ServerDatabase),
            (ClientDatabase, ClientDatabase),
            (ServerDatabase, ServerDatabase),
        ):
            with self.subTest(first=first.side, second=second.side):
                home = self.root / (first.side + "-" + second.side)
                home.mkdir()
                ready, results = ctx.Barrier(2), ctx.Queue()
                self.addCleanup(results.close)
                processes = [
                    ctx.Process(
                        target=open_together, args=(factory, home, ready, results)
                    )
                    for factory in (first, second)
                ]
                for process in processes:
                    process.start()
                try:
                    for process in processes:
                        process.join(timeout=30)
                        self.assertEqual(process.exitcode, 0)
                finally:
                    for process in processes:
                        if process.is_alive():
                            process.kill()
                            process.join()

                files = list(home.glob("*.db"))
                self.assertEqual(len(files), 1)
                winner = files[0].stem
                self.assertCountEqual(
                    [results.get(timeout=2) for _ in processes],
                    [winner, winner if first is second else None],
                )
                factory = first if first.side == winner else second
                factory(home).engine.dispose()
