"""Run bundled resources through the same workspace actions used by Electron."""

import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile

from client.demos import NAMES, definitions, excel, quality, run_example, title
from client.engine.cli import Local


class DemoTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.local = Local(self.home)
        self.addCleanup(self.local.db.engine.dispose)

    def test_load_is_idempotent_without_install_or_execution(self):
        expected = set()
        for name in NAMES:
            expected.update(spec["uuid"] for spec in definitions(name))
            for _ in range(2):
                items = self.local.action({"action": "seed", "demo": name})
                self.assertEqual({item["uuid"] for item in items}, expected)
                self.assertEqual(len(items), len(expected))
        self.assertFalse((self.home / "environments").exists())
        self.assertFalse((self.home / "logs").exists())
        with self.assertRaisesRegex(ValueError, "未知示例"):
            self.local.action({"action": "seed", "demo": "../local"})

    def test_serial_and_parallel_assistants(self):
        self.assertEqual(run_example(self.local, "title"), title.EXPECTED)
        self.assertEqual(run_example(self.local, "quality"), quality.EXPECTED)
        assistant = quality.examples()[-1]
        for good, defects, expected in (
            (980, 20, "达标"),
            (979, 21, "超标"),
            (0, 0, "待抽检"),
        ):
            result = self.local.action(
                dict(
                    action="run",
                    uuid=assistant["uuid"],
                    version=assistant["version"],
                    confirmed=True,
                    inputs=dict(quality.INPUTS, good_count=good, defect_count=defects),
                )
            )
            self.assertEqual(result["verdict"], expected)

    def test_excel_requires_explicit_output_and_never_overwrites(self):
        with self.assertRaises(ValueError):
            run_example(self.local, "excel")
        target = self.home / "summary.xlsx"
        target.write_bytes(b"original")
        with self.assertRaises(FileExistsError):
            run_example(self.local, "excel", self.home)
        self.assertEqual(target.read_bytes(), b"original")
        self.assertFalse((self.home / "orders.xlsx").exists())

    @unittest.skipUnless(
        sys.platform in ("darwin", "win32") and os.getenv("WF_WHEELHOUSE"),
        "需要 Windows/macOS 和含 Excel 依赖的 WF_WHEELHOUSE",
    )
    def test_excel_output_in_one_cached_venv(self):
        with patch.dict(
            os.environ, WF_PIP_INDEX_URL="", WF_PACKAGE_INDEX="", WF_PACKAGE_LOCK=""
        ):
            result = run_example(self.local, "excel", self.home / "演示 工作簿")
        for key in ("source", "result"):
            with ZipFile(result.pop(key)) as book:
                self.assertIsNone(book.testzip())
                self.assertIn("xl/worksheets/sheet1.xml", book.namelist())
        self.assertEqual(result, excel.EXPECTED)
        self.assertEqual(len(list((self.home / "environments").glob("*/seal"))), 1)
