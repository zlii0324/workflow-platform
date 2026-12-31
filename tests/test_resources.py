"""Run using python -m unittest tests.test_resources from the project root."""

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from sqlalchemy import func, select

from client.engine.storage import ClientDatabase
from server.database.models import ServerDatabase
from shared.database import now, uid
from shared.protocol import digest, validate


def sample(**changes):
    field = {"type": "integer", "description": "数量", "minimum": 0}
    schema = {"type": "object", "properties": {"count": field}, "required": ["count"]}
    return {
        "kind": "step",
        "uuid": uid(),
        "version": "1.0.0",
        "name": "计数",
        "description": "返回数量",
        "scenarios": ["统计"],
        "tags": ["数据"],
        "input_schema": schema,
        "output_schema": schema,
        "code": "def execute(inputs, context):\n    return inputs\n",
        **changes,
    }


def aggregate(child, kind):
    node = {"uuid": child["uuid"], "version": child["version"]}
    return {
        k: v
        for k, v in sample(
            kind=kind,
            nodes=[
                dict(
                    node,
                    id="first",
                    bindings={"count": {"source": "input", "path": "/count"}},
                ),
                dict(
                    node,
                    id="second",
                    depends_on=["first"],
                    bindings={
                        "count": {"source": "node", "node": "first", "path": "/count"}
                    },
                ),
            ],
            outputs={"count": {"source": "node", "node": "second", "path": "/count"}},
        ).items()
        if k != "code"
    }


class ClientResources(unittest.TestCase):
    side = "client"

    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        database = ClientDatabase if self.side == "client" else ServerDatabase
        self.db = database(Path(folder.name))
        self.addCleanup(self.db.engine.dispose)
        self.owner = uid()
        if self.side == "server":
            with self.db.session(write=True) as session:
                session.add(
                    self.db.tables["t_user"](
                        id=self.owner,
                        user_uuid=uid(),
                        login_name="tester",
                        display_name="tester",
                        password_hash="placeholder",
                        is_active=1,
                        created_at=now(),
                        updated_at=now(),
                    )
                )

    def repo(self, session):
        return self.db.resources(session)

    def test_refuse_session_from_other_library(self):
        with TemporaryDirectory() as directory:
            other = ClientDatabase(directory)
            try:
                with other.session() as session:
                    with self.assertRaisesRegex(ValueError, "文件库和数据库会话不匹配"):
                        self.repo(session)
            finally:
                other.engine.dispose()

    def test_full_graph_and_normalization(self):
        step = sample(
            platforms=["windows"],
            capabilities=["file_read"],
            requirements=[
                dict(
                    platform="windows",
                    requirement_kind="driver",
                    requirement_key="test",
                    instruction="install",
                )
            ],
            dependencies=[{"name": "my_lib", "version": "1"}],
            wheels=[
                dict(
                    platform="windows",
                    cpu_arch="x64",
                    python_abi="cp313",
                    package_name="my-lib",
                    package_version="1",
                    is_direct=True,
                    wheel_name="demo.whl",
                    sha256="a" * 64,
                )
            ],
        )
        flow = aggregate(step, "workflow")
        assistant = aggregate(flow, "assistant")
        with self.db.session(write=True) as session:
            r = self.repo(session)
            for obj in (step, flow, assistant):
                validate(obj, r.load)
                vid = r.save(obj, self.owner)
                self.assertEqual(vid, r.save(obj, self.owner))
                self.assertEqual(vid, r.version_id(obj["uuid"], obj["version"]))
                self.assertEqual(r.load(obj["uuid"], obj["version"]), obj)
        with self.db.session() as session:
            r = self.repo(session)
            self.assertEqual(len(r.list()), 3)
            for row in r.list():
                self.assertNotIn("code", row)
                self.assertEqual(row["owner"], self.owner)
                self.assertEqual(
                    row["content_hash"], digest(r.load(row["uuid"], row["version"]))
                )
            for name, total in {
                "resource": 3,
                "resource_version": 3,
                "step_version": 1,
                "script_file": 1,
                "step_platform": 1,
                "step_dependency": 1,
                "step_requirement": 1,
                "step_wheel": 1,
                "step_capability": 1,
                "workflow_node": 2,
                "workflow_edge": 1,
                "workflow_mapping": 3,
                "assistant_node": 2,
                "assistant_edge": 1,
                "assistant_mapping": 3,
                "resource_parameter": 6,
                "resource_scenario": 3,
                "category": 1,
                "tag": 1,
                "resource_tag": 3,
            }.items():
                cls = self.db.tables["t_" + name]
                self.assertEqual(
                    session.scalar(select(func.count()).select_from(cls)), total, name
                )
            self.assertEqual(
                session.connection().exec_driver_sql("pragma foreign_key_check").all(),
                [],
            )

    def test_conflict_tamper_and_ownership(self):
        obj = sample()
        with self.db.session(write=True) as session:
            r = self.repo(session)
            vid = r.save(obj, self.owner)
            with self.assertRaises(ValueError):
                r.save(dict(obj, version="1.0.1"), uid())
            with self.assertRaises(ValueError):
                r.save(dict(obj, name="其他名称"), self.owner)
            r.save(dict(obj, name="另一版", version="1.0.1"), self.owner)
        folder = self.db.root / vid
        self.assertNotIn(
            "code", json.loads((folder / "manifest.json").read_text("utf-8"))
        )
        (folder / "main.py").write_text("changed", encoding="utf-8")
        with self.db.session() as session:
            with self.assertRaisesRegex(ValueError, "完整性"):
                self.repo(session).load(obj["uuid"], obj["version"])

    def test_custom_categories_only_trim_outer_whitespace_and_preserve_definitions(self):
        groups = {
            "general": [" ", "general"],
            "通用": ["通用"],
            "GENERAL": ["GENERAL"],
            "Outlook": ["Outlook"],
            "outlook": ["outlook"],
            "钉钉": ["钉钉"],
            "DingTalk": ["DingTalk"],
            "IT 运维": [" IT 运维 ", "IT 运维"],
            "IT   运维": ["IT   运维"],
            "it 运维": ["it 运维"],
        }
        expected = {}
        with self.db.session(write=True) as session:
            repo = self.repo(session)
            for code, labels in groups.items():
                for label in labels:
                    spec = sample(category=label)
                    expected[spec["uuid"]] = code
                    repo.save(spec, self.owner)
                    self.assertEqual(repo.load(spec["uuid"], spec["version"]), spec)
            category = self.db.tables["t_category"]
            self.assertCountEqual(session.scalars(select(category.code)), groups)
            # Rows written by an older release may include outer whitespace.
            session.query(category).filter_by(code="钉钉").one().code = " 钉钉 "
            session.flush()
            self.assertEqual({r["uuid"]: r["category"] for r in repo.list()}, expected)

    def test_rollback_and_failed_file_publish(self):
        with self.assertRaises(RuntimeError), self.db.session(write=True) as session:
            self.repo(session).save(sample(), self.owner)
            raise RuntimeError("fail after file publication")
        self.assertEqual(list(self.db.root.iterdir()), [])
        with patch.object(Path, "rename", side_effect=OSError("publish failed")):
            with self.assertRaises(OSError), self.db.session(write=True) as session:
                self.repo(session).save(sample(), self.owner)
        self.assertEqual(list(self.db.root.iterdir()), [])
        with self.db.session() as session:
            self.assertEqual(self.repo(session).list(), [])


class ServerResources(ClientResources):
    side = "server"
