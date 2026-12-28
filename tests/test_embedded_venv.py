"""Regression checks for the Windows embeddable runtime without requiring venv."""

import hashlib
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from client.engine.embedded_venv import create


class EmbeddedVenvTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.runtime = self.home / "客户端 runtime"
        self.runtime.mkdir()
        self.folder = self.home / "build-1" / "venv"

    def mock_runtime(self):
        for name in (
            "python.exe",
            "python313.dll",
            "python3.dll",
            "vcruntime140.dll",
            "python313.zip",
            "_sqlite3.pyd",
            "sqlite3.dll",
        ):
            (self.runtime / name).write_bytes(name.encode())
        (self.runtime / "python313._pth").touch()

    def publish(self):
        for package in (self.runtime / "Lib/site-packages", self.home / "backend"):
            package.mkdir(parents=True)
            (package / "host_only.py").write_text("raise AssertionError", "utf-8")
        original = "python313.zip\n.\nLib/site-packages\n../backend\nimport site\n"
        host_pth = self.runtime / "python313._pth"
        host_pth.write_text(original, "utf-8")
        with patch.object(sys, "executable", str(self.runtime / "python.exe")):
            create(self.folder)
        self.assertEqual(host_pth.read_text("utf-8"), original)
        target = self.folder.rename(self.home / "已发布环境")
        scripts = target / "Scripts"
        site = target / "Lib" / "site-packages"
        self.assertEqual(list(site.iterdir()), [])
        for binary in [self.runtime / "python.exe", *self.runtime.glob("*.dll")]:
            self.assertEqual((scripts / binary.name).read_bytes(), binary.read_bytes())
        config = (target / "pyvenv.cfg").read_text("utf-8").splitlines()
        self.assertIn(f"home = {self.runtime}", config)
        self.assertIn("include-system-site-packages = false", config)
        lines = (scripts / "python313._pth").read_text("utf-8").splitlines()
        self.assertEqual(lines.pop(), "import site")
        stdlib = scripts if "#" in str(self.runtime) else self.runtime
        self.assertEqual(
            [(scripts / line).resolve() for line in lines],
            [stdlib / "python313.zip", stdlib, site],
        )
        self.assertTrue((stdlib / "_sqlite3.pyd").is_file())
        self.assertTrue((stdlib / "python313.zip").is_file())
        return target

    def test_empty_directory_and_relocation(self):
        self.mock_runtime()
        self.folder.mkdir(parents=True)
        self.publish()

    def test_hash_in_base_path_is_not_parsed_as_a_comment(self):
        self.runtime = self.runtime.rename(self.home / "user#1")
        self.mock_runtime()
        self.publish()

    def test_incomplete_runtime_and_occupied_directory(self):
        with patch.object(sys, "executable", str(self.runtime / "python.exe")):
            with self.assertRaises(FileNotFoundError):
                create(self.folder)
            self.mock_runtime()
            self.folder.mkdir(parents=True)
            existing = self.folder / "pyvenv.cfg"
            existing.write_bytes(b"original")
            with self.assertRaises(FileExistsError):
                create(self.folder)
            self.assertEqual(existing.read_bytes(), b"original")

    def test_distribution_archive(self):
        root = Path(__file__).resolve().parents[1]
        archive = root / "client/packages/downloads/python.zip"
        if not archive.is_file():
            archive = root.parent / "packages/downloads/python.zip"
        if not archive.is_file():
            self.skipTest("需要内网包中的嵌入式 Python 压缩包")
        with archive.open("rb") as stream:
            self.assertEqual(
                hashlib.file_digest(stream, "sha256").hexdigest(),
                "8766a8775746235e23cf5aee5027ab1060bb981d93110577adcf3508aa0cbd55",
            )
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(self.runtime)
        target = self.publish()
        if sys.platform == "win32":
            (target / "Lib/site-packages/env_only.py").write_text("value = 42", "utf-8")
            subprocess.run(
                [
                    target / "Scripts/python.exe",
                    "-I",
                    "-B",
                    "-c",
                    "import sys, sqlite3, ssl, ctypes, env_only\n"
                    "from importlib.util import find_spec\n"
                    "from pathlib import Path\n"
                    "assert Path(sys.prefix).resolve() == Path(sys.argv[1])\n"
                    "assert sys.prefix != sys.base_prefix and env_only.value == 42\n"
                    "assert find_spec('host_only') is None\n",
                    target,
                ],
                cwd=self.home,
                check=True,
                timeout=20,
            )
