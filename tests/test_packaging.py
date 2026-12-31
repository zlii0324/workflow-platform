"""Verify bundle contents without creating an installer or downloading dependencies."""

import importlib.util
import json
import plistlib
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from client.packaging import build


class PackagingTests(unittest.TestCase):
    def test_mac_application_icon_is_in_bundle_before_signing(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            electron = work / "node_modules/electron/dist"
            contents = electron / "Electron.app/Contents"
            (contents / "MacOS").mkdir(parents=True)
            (contents / "MacOS/Electron").touch()
            (contents / "Resources").mkdir()
            (contents / "Info.plist").write_bytes(plistlib.dumps({
                "CFBundleIconName": "Electron", "CFBundleIconFile": "electron.icns",
            }))
            (electron / "LICENSES.chromium.html").touch()

            def check_bundle(command, *args, **kwargs):
                if command == "codesign" and "--sign" in args:
                    bundle = args[-1] / "Contents"
                    info = plistlib.loads((bundle / "Info.plist").read_bytes())
                    self.assertNotIn("CFBundleIconName", info)
                    self.assertEqual(info["CFBundleIconFile"], "WorkflowStudio.icns")
                    icon = (bundle / "Resources" / info["CFBundleIconFile"]).read_bytes()
                    self.assertEqual(icon, (build.ICONS / "WorkflowStudio.icns").read_bytes())
                    self.assertEqual(struct.unpack_from(">4sI", icon), (b"icns", len(icon)))

            with (
                patch.object(build, "CLIENT", work),
                patch.object(build, "mac_runtime"),
                patch.object(build, "common"),
                patch.object(build, "run", side_effect=check_bundle) as run,
            ):
                build.mac(work, work)
                self.assertTrue(any("--sign" in call.args for call in run.call_args_list))

    @unittest.skipUnless(importlib.util.find_spec("lief"), "Windows build tool required")
    def test_windows_icon_in_empty_and_existing_resource_trees(self):
        from lief import PE

        # No executable code or compiler needed. Use an empty PE section as the
        # fixture, then rebuild its icons just as we replace Electron's defaults.
        section = PE.Section(".text")
        section.content = [0] * 512
        section.size = section.virtual_size = 512
        factory = PE.Factory.create(PE.PE_TYPE.PE32_PLUS)
        factory.add_section(section)
        with tempfile.TemporaryDirectory() as directory:
            exe = Path(directory) / "fixture.exe"
            factory.get().write(exe)
            for _ in range(2):
                build.windows_icon(exe)
                binary = PE.parse(exe)
                icons = list(binary.resources_manager.icons)
                sizes = [icon.width or 256 for icon in icons]
                self.assertTrue({16, 32, 48, 256}.issubset(sizes))
                self.assertEqual(len(sizes), len(set(sizes)))
                self.assertTrue(all(bytes(icon.pixels).startswith(b"\x89PNG") for icon in icons))

    def test_client_and_standalone_contents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ui = root / "ui"
            (ui / "dist").mkdir(parents=True)
            (ui / "dist/index.html").write_text("test")
            with self.assertRaisesRegex(ValueError, "graph.cjs"):
                build.common(root, root / "site", "test", root, ui)
            (ui / "dist/graph.cjs").write_text("test")
            with self.assertRaisesRegex(ValueError, "llm-agent.cjs"):
                build.common(root, root / "site", "test", root, ui)
            (ui / "dist/llm-agent.cjs").write_text("bundled network client")
            workstation_files = {"opencode", "opencode.exe", "opencode.json", "opencode.jsonc"}
            for filename in workstation_files:
                (ui / "dist" / filename).write_text("local OpenCode fixture")
            for name in ("react", "react-dom", "scheduler", "lucide-react", "electron", "undici"):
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
                    self.assertTrue((app / "dist/graph.cjs").is_file())
                    self.assertFalse(any(p.name in workstation_files for p in resources.rglob("*")))
                    self.assertEqual((app / "llm-agent.cjs").read_text(), "bundled network client")
                    config = json.loads((app / "package.json").read_bytes())
                    self.assertIs(config["workflowStandalone"], standalone)
                    self.assertTrue((app / config["main"]).is_file())
                    for name in ("ai-settings.cjs", "ai-revision.cjs", "candidate-shapes.cjs", "local-settings.cjs", "reader.cjs",
                                 "chat-store.cjs", "mcp-service.cjs", "mcp-tools.cjs", "mcp-transport.cjs",
                                 "residents.cjs", "opencode-cli.cjs", "opencode-config.cjs"):
                        self.assertTrue((app / name).is_file())
                    backend = resources / "backend"
                    for file in (
                        "client/engine/cli.py",
                        "client/engine/mcp_stdio.py",
                        "client/engine/runner.py",
                        "client/engine/worker.py",
                        "client/engine/embedded_venv.py",
                        "client/engine/index_download.py",
                        "client/demos/title.py",
                        "client/demos/quality.py",
                        "client/demos/excel.py",
                        "client/migration/client.sql",
                        "client/migration/client_v12_publisher.sql",
                        "client/migration/client_v12_categories.sql",
                        "client/engine/categories.py",
                        "client/engine/removal.py",
                        "client/engine/generated.py",
                        "shared/database.py",
                        "shared/branch_regex.py",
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
            self.assertNotIn("lief", names)
            self.assertTrue(
                {"pip", "sqlalchemy", "cryptography", "psutil", "google-re2"} <= set(names)
            )
            for name in ("flask", "waitress", "python-dotenv", "colorama"):
                self.assertEqual(name in names, standalone)
        self.assertNotEqual(
            build.package_path("Windows-x64.exe", False),
            build.package_path("Windows-x64.exe", True),
        )
