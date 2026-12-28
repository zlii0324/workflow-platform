"""Verify bundle contents without creating an installer or downloading dependencies."""

import json
import tempfile
import unittest
from pathlib import Path

from client.packaging import build


class PackagingTests(unittest.TestCase):
    def test_client_and_standalone_contents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ui = root / "ui"
            (ui / "dist").mkdir(parents=True)
            (ui / "dist/index.html").write_text("test")
            for name in ("react", "react-dom", "scheduler", "lucide-react", "electron"):
                notice = ui / "notices" / name
                notice.mkdir(parents=True)
                (notice / "package.json").write_text('{"version":"test"}')

            for standalone in (False, True):
                with self.subTest(standalone=standalone):
                    resources = root / ("standalone" if standalone else "client")
                    resources.mkdir()
                    build.common(
                        resources,
                        root / "site",
                        "test",
                        root,
                        ui,
                        standalone=standalone,
                    )
                    app = resources / "app"
                    self.assertTrue((app / "dist/index.html").is_file())
                    config = json.loads((app / "package.json").read_bytes())
                    self.assertIs(config["workflowStandalone"], standalone)
                    self.assertTrue((app / config["main"]).is_file())
                    self.assertTrue((app / "ai-settings.cjs").is_file())
                    backend = resources / "backend"
                    for file in (
                        "client/engine/cli.py",
                        "client/engine/runner.py",
                        "client/engine/worker.py",
                        "client/engine/embedded_venv.py",
                        "client/engine/index_download.py",
                        "client/demos/title.py",
                        "client/demos/quality.py",
                        "client/demos/excel.py",
                        "client/migration/client.sql",
                        "shared/database.py",
                        "shared/resources.py",
                    ):
                        self.assertTrue((backend / file).is_file(), file)
                    self.assertEqual((backend / "server").exists(), standalone)
                    for file in (
                        "standalone.py",
                        "router/admin.html",
                        "migration/server.sql",
                    ):
                        self.assertEqual(
                            (backend / "server" / file).is_file(), standalone
                        )
                    excluded = {
                        ".venv",
                        ".env",
                        "out",
                        "packages",
                        "node_modules",
                        "steps",
                        "packaging",
                    }
                    for file in backend.rglob("*"):
                        self.assertNotIn(file.name, excluded)
                        if file.is_file():
                            self.assertIn(file.suffix, {".py", ".sql", ".html"})

    def test_windows_runtime_pins(self):
        for standalone in (False, True):
            names = [
                line.split("==")[0]
                for line in build.requirements(standalone, windows=True)
            ]
            self.assertEqual(len(names), len(set(names)))
            self.assertTrue(
                {"pip", "sqlalchemy", "cryptography", "psutil"} <= set(names)
            )
            for name in ("flask", "waitress", "python-dotenv", "colorama"):
                self.assertEqual(name in names, standalone)
        self.assertNotEqual(
            build.package_path("Windows-x64.exe", False),
            build.package_path("Windows-x64.exe", True),
        )
