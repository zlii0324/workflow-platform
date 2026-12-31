"""Offline tests and an opt-in, local MySQL compatibility run over a Unix socket."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from sqlalchemy import String, UniqueConstraint, create_engine, inspect
from sqlalchemy.dialects import mysql
from sqlalchemy.engine import URL
from sqlalchemy.exc import OperationalError
from sqlalchemy.schema import CreateIndex, CreateTable

from server.database import oceanbase as ob
from server.database.migrate import migrate
from server.database.oceanbase_schema import metadata
from server.app import create_app

CREDENTIALS = {
    "WF_OB_USER": "fixture@tenant#cluster",
    "WF_OB_PASSWORD": "fixture+/@:#%",
}
MODULE = "server.database.oceanbase"


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def test_url_defaults_and_credential_handling(self):
        url = ob.database_url(CREDENTIALS)
        self.assertEqual(url.host, "nd-test-dbcloud.catlbattery.com")
        self.assertEqual((url.port, url.database), (2883, "digital_divide"))
        self.assertEqual(url.username, CREDENTIALS["WF_OB_USER"])
        self.assertEqual(url.password, CREDENTIALS["WF_OB_PASSWORD"])
        self.assertNotIn(url.password, str(url))
        raw = url.render_as_string(hide_password=False)
        self.assertEqual(ob.database_url({"WF_DATABASE_URL": raw}), url)
        with self.assertRaises(ValueError):
            ob.database_url(dict(CREDENTIALS, WF_DATABASE_URL=raw))
        with self.assertRaises(ValueError):
            ob.database_url({"WF_DATABASE_URL": "sqlite:///file"})
        with self.assertRaises(ValueError):
            ob.database_url({"WF_OB_USER": "partial"})
        with self.assertRaises(ValueError):
            ob.database_url(dict(CREDENTIALS, WF_OB_PORT="70000"))

    @patch(MODULE + "._engine")
    def test_absent_credentials_and_standalone_never_connect(self, engine):
        for env, standalone in [
            ({}, False),
            (CREDENTIALS, True),
            (dict(CREDENTIALS, WF_DB_BACKEND="sqlite"), False),
        ]:
            db = ob.open_database(self.home, env, standalone=standalone)
            self.assertEqual(db.backend, "sqlite")
            db.engine.dispose()
        for env in (
            {"WF_ENV": "prod"},
            {"WF_ENV": "test"},
            {"WF_DB_BACKEND": "oceanbase"},
        ):
            with self.assertRaises(RuntimeError):
                ob.open_database(self.home, env)
        engine.assert_not_called()

    @patch(MODULE + "._engine")
    def test_connect_failure_falls_back_once_sanitized(self, engine):
        engine.return_value.connect.side_effect = OperationalError(
            "SELECT 1", (), OSError(2003, str(CREDENTIALS))
        )
        with self.assertLogs(MODULE, "WARNING") as captured:
            db = ob.open_database(self.home, CREDENTIALS)
        self.addCleanup(db.engine.dispose)
        self.assertEqual(db.backend, "sqlite")
        self.assertTrue(db.file.exists())
        engine.return_value.dispose.assert_called_once()
        diagnostic = "".join(captured.output)
        self.assertIn("2003", diagnostic)
        self.assertIn("SQLite", diagnostic)
        for secret in CREDENTIALS.values():
            self.assertNotIn(secret, diagnostic)
        with self.assertRaisesRegex(RuntimeError, "OceanBase") as failure:
            ob.open_database(self.home, dict(CREDENTIALS, WF_DB_BACKEND="oceanbase"))
        self.assertNotIn("fixture", str(failure.exception))

    @patch(MODULE + "._engine")
    def test_prefer_remote_and_fail_closed_after_connection(self, engine):
        with patch(MODULE + ".OceanBaseDatabase") as remote:
            self.assertIs(ob.open_database(self.home, CREDENTIALS), remote.return_value)
            remote.assert_called_once_with(self.home, engine.return_value)
            remote.side_effect = RuntimeError("表结构不完整")
            with self.assertRaisesRegex(RuntimeError, "表结构"):
                ob.open_database(self.home, CREDENTIALS)
        self.assertFalse((self.home / "server.db").exists())
        engine.return_value.dispose.assert_called_once()

    def test_mysql_ddl_preserves_indexes_and_column_types(self):
        schema = metadata()
        dialect = mysql.dialect()
        self.assertEqual(len(schema.tables), 43)
        for table in schema.sorted_tables:
            self.assertTrue(table.primary_key)
            ddl = str(CreateTable(table).compile(dialect=dialect))
            self.assertIn("utf8mb4_bin", ddl)
            for fk in table.foreign_keys:
                self.assertEqual(str(fk.parent.type), str(fk.column.type))
            for index in [
                table.primary_key,
                *table.indexes,
                *(k for k in table.constraints if isinstance(k, UniqueConstraint)),
            ]:
                sizes = []
                for col in index.columns:
                    if isinstance(col.type, String):
                        self.assertIsNotNone(col.type.length, str(col))
                        sizes.append(4 * col.type.length)
                    else:
                        sizes.append(8)
                self.assertLessEqual(sum(sizes), 3072, table.name)
        grants = schema.tables["t_dependency_grant"]
        index = next(i for i in grants.indexes if i.name == "ux_grant_active")
        self.assertIn("active_grant", str(CreateIndex(index).compile(dialect=dialect)))
        self.assertIn("revoked_at IS NULL", str(grants.c.active_grant.computed.sqltext))
        self.assertGreaterEqual(
            schema.tables["t_user"].c.password_hash.type.length, 256
        )

    def test_refuse_sqlite_as_copy_destination(self):
        db = ob.open_database(self.home, {})
        self.addCleanup(db.engine.dispose)
        with self.assertRaisesRegex(ValueError, "OceanBase"):
            migrate(db)


@unittest.skipUnless(
    os.getenv("WF_TEST_MYSQL_SOCKET"), "需显式指定隔离本机 MySQL socket"
)
class MySQLIntegrationTests(unittest.TestCase):
    def setUp(self):
        socket = os.environ["WF_TEST_MYSQL_SOCKET"]
        self.assertTrue(Path(socket).is_socket())
        url = URL.create(
            "mysql+pymysql",
            username=os.getenv("WF_TEST_MYSQL_USER", "root"),
            password=os.getenv("WF_TEST_MYSQL_PASSWORD"),
            query={"unix_socket": socket, "charset": "utf8mb4"},
        )
        # Never use a configured service DB. The only DDL target is this fresh random name.
        database = "workflow_test_" + uuid4().hex
        admin = create_engine(url, hide_parameters=True)
        self.addCleanup(admin.dispose)
        with admin.connect() as conn:
            conn.exec_driver_sql(f"CREATE DATABASE {database} CHARACTER SET utf8mb4")

        def drop():
            with admin.connect() as conn:
                conn.exec_driver_sql(f"DROP DATABASE {database}")

        self.addCleanup(drop)
        patcher = patch(
            MODULE + ".database_url", return_value=url.set(database=database)
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        env = patch.dict(
            os.environ,
            WF_ADMIN="admin",
            WF_ENV="dev",
            WF_DB_BACKEND="oceanbase",
            PYTHON_DOTENV_DISABLED="1",
        )
        env.start()
        self.addCleanup(env.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def test_migrate_and_reopen(self):
        from client.demos.title import examples

        account = dict(login="admin", password=uuid4().hex)
        app = create_app(self.home, account["password"], standalone=True)
        self.addCleanup(app.db.engine.dispose)
        client = app.test_client()
        reply = client.post("/api/login", json=account).json
        headers = {"Authorization": "Bearer " + reply["token"]}
        specs = examples()
        self.assertEqual(
            client.post(
                "/api/resources", json={"items": specs}, headers=headers
            ).status_code,
            201,
        )
        app.db.engine.dispose()
        db = ob.open_database(self.home)
        self.addCleanup(db.engine.dispose)
        self.assertEqual(db.backend, "oceanbase")
        script = next(db.root.glob("*/main.py"))
        contents = script.read_bytes()
        script.write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "完整性"):
            migrate(db)
        script.write_bytes(contents)
        counts = migrate(db)
        self.assertEqual(counts["t_resource_version"], len(specs))
        with self.assertRaisesRegex(ValueError, "拒绝"):
            migrate(db)
        db.engine.dispose()
        restored = create_app(self.home)
        self.addCleanup(restored.db.engine.dispose)
        client = restored.test_client()
        login = client.post("/api/login", json=account).json
        self.assertEqual(login["public_key"], reply["public_key"])
        self.assertEqual(login["user"]["id"], reply["user"]["id"])
        headers = {"Authorization": "Bearer " + login["token"]}
        self.assertEqual(
            len(client.get("/api/resources", headers=headers).json["items"]), len(specs)
        )

    def test_direct_download_checks_nested_grants(self):
        from client.demos.title import examples
        from client.engine.cli import Local
        from client.engine.sync import Remote

        account = dict(login="admin", password=uuid4().hex)
        app = create_app(self.home, account["password"])
        self.addCleanup(app.db.engine.dispose)
        self.assertEqual(app.db.backend, "oceanbase")
        client = app.test_client()

        def post(path, body, token="", status=200):
            headers = {"Authorization": "Bearer " + token} if token else {}
            reply = client.post("/api/" + path, json=body, headers=headers)
            self.assertEqual(reply.status_code, status, (path, reply.get_json(silent=True)))
            return reply

        admin = post("login", account).json["token"]
        member = dict(login="reader", password=uuid4().hex)
        user = post("users", dict(member, display_name="接收人"), admin, 201).json
        login = post("login", member).json
        reader = login["token"]
        specs = examples()
        ids = post("resources", dict(items=specs), admin, 201).json["ids"]
        for vid in ids:
            post(f"resources/{vid}/review", dict(approved=True), admin)
        root = f"resources/{ids[-1]}/"
        post(root + "share", dict(user_id=user["id"]), admin)
        paths = ["/normalize", "/normalize/trim", "/normalize/upper"]
        post(root + "delegate", dict(paths=paths[:2]), admin)
        post(root + "prepare", dict(direct=True), reader, 403)
        post(root + "delegate", dict(paths=paths[2:]), admin)
        reply = post(root + "prepare", dict(direct=True), reader)
        self.assertEqual(reply.mimetype, "application/zip")
        self.assertFalse((self.home / "packages").exists())
        local = Local(self.home / "reader")
        self.addCleanup(local.db.engine.dispose)
        remote = Remote("http://127.0.0.1", login["public_key"], reader, user["uuid"])
        self.assertEqual(len(remote.receive(local, reply.data, specs[-1])), len(specs))
        post(root + "delegate", dict(paths=paths[2:], revoke=True), admin)
        post(root + "prepare", dict(direct=True), reader, 403)

    def test_new_remote_store_is_not_a_client_home(self):
        from client.engine.storage import ClientDatabase

        db = ob.open_database(self.home)
        self.addCleanup(db.engine.dispose)
        self.assertFalse((self.home / "server.db").exists())
        with db.engine.begin() as conn:
            # Recreate the old schema in this disposable database only. Both
            # columns participate in a CHECK, so dropping one alone can fail.
            kind = "CONSTRAINT" if conn.dialect.is_mariadb else "CHECK"
            for check in inspect(conn).get_check_constraints("t_user"):
                if "deleted_at" in check["sqltext"].lower():
                    name = conn.dialect.identifier_preparer.quote(check["name"])
                    conn.exec_driver_sql(f"ALTER TABLE t_user DROP {kind} {name}")
            conn.exec_driver_sql("ALTER TABLE t_user DROP COLUMN deleted_at")
        for _ in range(2):
            reopened = ob.open_database(self.home)
            self.addCleanup(reopened.engine.dispose)
            with reopened.engine.connect() as conn:
                conn.exec_driver_sql("SELECT deleted_at FROM t_user")
        with self.assertRaisesRegex(ValueError, "不同的数据目录"):
            ClientDatabase(self.home)
