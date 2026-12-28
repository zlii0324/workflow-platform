"""Exercise the actual pip resolver against a disposable loopback PEP 503 index."""

import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch
from urllib.parse import urlsplit

from client.engine.dependencies import DependencyError, prepare, venv_python
from tests.test_dependencies import step, wheel


class MirrorHandler(SimpleHTTPRequestHandler):
    def send_head(self):
        path = urlsplit(self.path).path
        self.server.requests.append(path)
        if path == "/simple/wf-alpha/" and getattr(self.server, "redirect", None):
            self.send_response(302)
            self.send_header("Location", self.server.redirect)
            self.end_headers()
            return None
        return super().send_head()

    def log_message(self, *args):
        pass


class PipMirrorTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.workspace = self.home / "workspace"
        self.workspace.mkdir()
        index = self.home / "mirror"
        self.hashes = {}
        for name in ("wf_alpha", "wf_beta"):
            folder = index / "simple" / name.replace("_", "-")
            folder.mkdir(parents=True)
            package = (
                wheel(folder, name, "from wf_beta import answer", "wf-beta>=1")
                if name == "wf_alpha"
                else wheel(folder, name)
            )
            digest = hashlib.sha256(package.read_bytes()).hexdigest()
            self.hashes[package.name] = digest
            (folder / "index.html").write_text(
                f'<html><body><a href="{package.name}#sha256={digest}">'
                f"{package.name}</a></body></html>",
                encoding="utf-8",
            )

        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(MirrorHandler, directory=str(index))
        )
        self.server.requests = []
        self.thread = Thread(
            target=self.server.serve_forever, args=(0.02,), daemon=True
        )
        self.thread.start()
        self.addCleanup(self.stop_mirror)
        env = patch.dict(
            os.environ,
            WF_PIP_INDEX_URL=f"http://127.0.0.1:{self.server.server_port}/simple/",
            WF_WHEELHOUSE="",
            WF_PACKAGE_INDEX="",
            WF_PACKAGE_LOCK="",
            WF_PIP_CERT="",
            WF_DEPENDENCY_TIMEOUT="30",
        )
        env.start()
        self.addCleanup(env.stop)

    def stop_mirror(self):
        if self.thread.is_alive():
            self.server.shutdown()
            self.thread.join()
            self.server.server_close()

    def answer(self, root):
        return subprocess.check_output(
            [
                venv_python(root),
                "-I",
                "-B",
                "-c",
                "import wf_alpha; print(wf_alpha.answer)",
            ],
            timeout=15,
        ).strip()

    def test_transitive_download_and_offline_reuse(self):
        root = prepare(self.workspace, [step()])
        self.assertEqual(self.answer(root), b"42")
        lock = (root.parent / "requirements.txt").read_text("utf-8")
        for package, digest in self.hashes.items():
            name = package.split("-")[0].replace("_", "-")
            self.assertIn(f"/simple/{name}/{package}", self.server.requests)
            self.assertIn(f"{name}==1.0 --hash=sha256:{digest}", lock)

        self.stop_mirror()
        with (
            patch("socket.getaddrinfo", side_effect=AssertionError),
            patch("subprocess.Popen", side_effect=AssertionError),
        ):
            cached = prepare(self.workspace, [step()])
        self.assertEqual(cached, root)
        self.assertEqual(self.answer(cached), b"42")

    def test_complete_local_wheelhouse_avoids_mirror(self):
        local = self.home / "wheelhouse"
        local.mkdir()
        wheel(local, "wf_alpha", "from wf_beta import answer", "wf-beta>=1")
        wheel(local, "wf_beta", "answer = 73")
        os.environ["WF_WHEELHOUSE"] = str(local)
        root = prepare(self.workspace, [step()])
        self.assertEqual(self.answer(root), b"73")
        self.assertEqual(self.server.requests, [])

    def test_static_index_or_lock_is_incompatible_with_pip_index(self):
        manifest = self.home / "allowed.json"
        manifest.write_text(json.dumps(self.hashes), "utf-8")
        for other in (
            {"WF_PACKAGE_LOCK": str(manifest)},
            {"WF_PACKAGE_INDEX": "https://127.0.0.1/wheels"},
        ):
            with self.subTest(other=other), patch.dict(os.environ, other):
                with self.assertRaises(DependencyError) as exc:
                    prepare(self.workspace, [step()])
                self.assertEqual(exc.exception.code, "PERMISSION_DENIED")
        self.assertEqual(self.server.requests, [])

    def test_cross_origin_download_and_redirect_are_rejected(self):
        # Same loopback listener, different URL origin. Any attempted follow-up
        # would show up in the request log even if the eventual install failed.
        page = self.home / "mirror/simple/wf-alpha/index.html"
        package = next(page.parent.glob("*.whl")).name
        other = f"http://localhost:{self.server.server_port}/simple/wf-alpha/{package}"
        page.write_text(f'<a href="{other}">{package}</a>', "utf-8")
        for case in ("absolute link", "redirect"):
            with self.subTest(case=case):
                self.server.requests.clear()
                self.server.redirect = other if case == "redirect" else None
                with self.assertRaises(DependencyError) as exc:
                    prepare(self.workspace, [step()])
                self.assertEqual(exc.exception.code, "PERMISSION_DENIED")
                self.assertEqual(self.server.requests, ["/simple/wf-alpha/"])
                self.assertFalse(list(self.workspace.rglob("seal")))

    def test_missing_distribution(self):
        with self.assertRaises(DependencyError) as exc:
            prepare(self.workspace, [step("wf_missing")])
        self.assertEqual(exc.exception.code, "DEPENDENCY_MISSING")
        self.assertIn("/simple/wf-missing/", self.server.requests)
        self.assertFalse(list(self.workspace.rglob("seal")))
