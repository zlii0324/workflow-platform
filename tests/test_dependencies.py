"""Real, network-free CPython wheel installation and policy tests."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from client.dependencies import DependencyError, available, prepare


def step(name="wf_alpha", version="1.0"):
    return {"kind": "step", "dependencies": [{"name": name, "version": version}]}


def wheel(folder, name, body="answer = 42", requires=""):
    root = f"{name}-1.0.dist-info/"
    files = {
        name + ".py": body,
        root
        + "METADATA": (
            f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0\n"
            + (f"Requires-Dist: {requires}\n" if requires else "")
        ),
        root
        + "WHEEL": "Wheel-Version: 1.0\nGenerator: tests\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    files[root + "RECORD"] = "".join(
        f"{file},,\n" for file in [*files, root + "RECORD"]
    )
    path = folder / f"{name}-1.0-py3-none-any.whl"
    with zipfile.ZipFile(path, "w") as z:
        for file, contents in files.items():
            z.writestr(file, contents)
    return path


class DependencyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.local = self.home / "local"
        self.local.mkdir()
        env = patch.dict(
            os.environ,
            {
                "WF_WHEELHOUSE": str(self.local),
                "WF_PACKAGE_INDEX": "",
                "WF_PACKAGE_LOCK": "",
                "WF_DEPENDENCY_TIMEOUT": "30",
            },
        )
        env.start()
        self.addCleanup(env.stop)

    def fails(self, code, specs=None, **kwargs):
        with self.assertRaises(DependencyError) as error:
            prepare(self.home, specs or [step()], **kwargs)
        self.assertEqual(error.exception.code, code)
        self.assertFalse(list(self.home.glob("environments/build-*")))
        return error.exception.message

    def test_isolation_transitive_lock_and_offline_reuse(self):
        wheel(self.local, "wf_beta")
        wheel(self.local, "wf_alpha", "from wf_beta import answer", "wf-beta>=1")
        packages = prepare(self.home, [step(), step("WF.Alpha")])
        lock = (packages.parent / "requirements.txt").read_text()
        for name in ("wf-alpha", "wf-beta"):
            self.assertIn(f"{name}==1.0 --hash=sha256:", lock)
        self.assertNotIn(str(packages), sys.path)
        self.assertEqual(
            subprocess.check_output(
                [
                    sys.executable,
                    "-I",
                    "-S",
                    "-B",
                    "-c",
                    "import sys; sys.path.append(sys.argv[1]); import wf_alpha; print(wf_alpha.answer)",
                    str(packages),
                ]
            ).strip(),
            b"42",
        )
        self.local.rename(self.home / "removed")
        with patch("client.dependencies.subprocess.Popen", side_effect=AssertionError):
            self.assertEqual(packages, prepare(self.home, [step()]))
        (packages / "wf_beta.py").write_text("answer = 0")
        self.fails("INTEGRITY_ERROR")

    def test_worker_imports_only_from_selected_environment(self):
        from client.runner import Runner, RunnerError
        from tests.test_runner import step as runnable

        wheel(self.local, "wf_alpha")
        runner = Runner(self.home, lambda *_: None)
        spec = runnable(
            'import wf_alpha\n    return {"x": wf_alpha.answer}',
            dependencies=step()["dependencies"],
        )
        self.assertEqual(runner.run(spec, {"x": 0}), {"x": 42})
        spec["dependencies"] = []
        with self.assertRaises(RunnerError) as error:
            runner.run(spec, {"x": 0})
        self.assertEqual(error.exception.code, "DEPENDENCY_MISSING")

    def test_no_implicit_sources_or_system_dependencies(self):
        os.environ["WF_WHEELHOUSE"] = ""
        self.assertIsNone(prepare(self.home, [{"kind": "step"}]))
        with patch("client.dependencies.subprocess.Popen", side_effect=AssertionError):
            message = self.fails("DEPENDENCY_MISSING", [step("pip", "1.2")])
            self.assertIn("pip==1.2", message)

    def test_conflicts_and_no_dependency_injection(self):
        self.fails("DEPENDENCY_CONFLICT", [step(), step("wf.Alpha", "2.0")])
        self.fails("STEP_FORMAT_ERROR", [step("wf_alpha", "1.0\n--extra-index-url")])
        wheel(
            self.local,
            "wf_alpha",
            requires="wf_beta @ https://example.invalid/beta.whl",
        )
        self.fails("PERMISSION_DENIED")

    def test_pip_conflict_and_missing_transitive_dependency(self):
        wheel(self.local, "wf_alpha", requires="wf_beta>=2")
        self.assertIn("wf-beta", self.fails("DEPENDENCY_MISSING").replace("_", "-"))
        wheel(self.local, "wf_beta")
        self.fails("DEPENDENCY_CONFLICT", [step(), step("wf_beta")])

    def test_mirror_requires_approved_hashes_and_private_https(self):
        os.environ["WF_PACKAGE_INDEX"] = "https://127.0.0.1/wheels"
        self.fails("PERMISSION_DENIED")
        package = wheel(self.local, "wf_alpha")
        lock = self.home / "allowed.json"
        os.environ["WF_PACKAGE_LOCK"] = str(lock)
        lock.write_text(json.dumps({package.name: "0" * 64}))
        self.fails("INTEGRITY_ERROR")
        lock.write_text(
            json.dumps(
                {
                    "bin/"
                    + package.name: hashlib.sha256(package.read_bytes()).hexdigest()
                }
            )
        )
        os.environ["WF_WHEELHOUSE"] = ""
        for value in ("http://127.0.0.1", "https://8.8.8.8/"):
            os.environ["WF_PACKAGE_INDEX"] = value
            self.fails("PERMISSION_DENIED")
        os.environ["WF_PACKAGE_INDEX"] = "https://127.0.0.1/wheels"
        with patch("client.dependencies.request.build_opener") as opener:
            opener.return_value.open.return_value = package.open("rb")
            site = prepare(self.home, [step()])
            self.assertTrue((site / "wf_alpha.py").is_file())
            self.assertEqual(
                opener.return_value.open.call_args.args[0],
                "https://127.0.0.1/wheels/bin/" + package.name,
            )

    def test_candidates_are_read_only_and_match_platform(self):
        with patch(
            "client.dependencies.subprocess.Popen", side_effect=AssertionError
        ), patch("client.dependencies.socket.getaddrinfo", side_effect=AssertionError):
            self.assertTrue(available(self.home, {"kind": "step"}))
            self.assertFalse(available(self.home, step()))
            package = wheel(self.local, "wf_alpha")
            self.assertTrue(available(self.home, step()))
            self.assertFalse(available(self.home, [step(), step("wf.alpha", "2.0")]))
            package.rename(self.local / "wf_alpha-1.0-cp37-cp37-notreal.whl")
            self.assertFalse(available(self.home, step()))
            lock = self.home / "manifest.json"
            lock.write_text(json.dumps({package.name: "0" * 64}))
            os.environ.update(
                WF_PACKAGE_INDEX="https://mirror.intra/", WF_PACKAGE_LOCK=str(lock)
            )
            self.assertTrue(available(self.home, [step()]))
            self.assertFalse((self.home / "environments").exists())

    def test_complete_wheelhouse_never_uses_mirror(self):
        package = wheel(self.local, "wf_alpha")
        lock = self.home / "manifest.json"
        lock.write_text(
            json.dumps(
                {
                    package.name: hashlib.sha256(package.read_bytes()).hexdigest(),
                    "wf_alpha-1.0-cp37-cp37-other.whl": "0" * 64,
                }
            )
        )
        os.environ.update(
            WF_PACKAGE_INDEX="https://mirror.intra/", WF_PACKAGE_LOCK=str(lock)
        )
        with patch(
            "client.dependencies.socket.getaddrinfo", side_effect=AssertionError
        ):
            site = prepare(self.home, [step()])
            self.assertTrue(site.is_dir())
            package.unlink()
            self.assertTrue(available(self.home, [step()]))

    def test_cancellation_and_timeout(self):
        self.fails("USER_CANCELLED", cancelled=lambda: True)
        with patch("client.dependencies.time.monotonic", side_effect=[0, 31]):
            self.fails("TIMEOUT")
