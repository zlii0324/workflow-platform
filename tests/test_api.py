import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.sync import Remote
from server.app import create_app


class ServiceTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(
            os.environ, WF_ADMIN="admin", WF_ENV="dev", PYTHON_DOTENV_DISABLED="1"
        )
        env.start()
        self.addCleanup(env.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.app = create_app(root / "hub", "Unit-test-only.135")
        self.addCleanup(self.app.db.engine.dispose)
        self.pub = self.app.signing_key.public_key().public_bytes_raw().hex()
        self.c = self.app.test_client()
        self.admin = self.call(
            "login", dict(login="admin", password="Unit-test-only.135")
        )["token"]
        self.actor = self.call(
            "users",
            dict(login="worker", password="Unit-test-only.246", display_name="学员"),
            self.admin,
            201,
        )
        self.member = self.call(
            "login", dict(login="worker", password="Unit-test-only.246")
        )["token"]
        self.local = Local(root / "client")
        self.addCleanup(self.local.db.engine.dispose)
        self.items = examples()
        self.ids = self.call("resources", dict(items=self.items), self.admin, 201)[
            "ids"
        ]
        self.entry = "resources/" + self.ids[-1] + "/"

    def call(self, path, data=None, token="", status=200, *, method=None):
        resp = self.c.open(
            "/api/" + path,
            method=method or ("GET" if data is None else "POST"),
            headers={"Authorization": "Bearer " + token},
            json=data,
        )
        self.assertEqual(
            resp.status_code, status, (resp.status_code, resp.get_json(silent=True))
        )
        return resp.data if resp.mimetype == "application/zip" else resp.json

    def review(self, high=False):
        for i, vid in enumerate(self.ids):
            self.call(
                f"resources/{vid}/review",
                dict(approved=True, high_risk=high and i == 0),
                self.admin,
            )
        self.call(self.entry + "share", dict(user_id=self.actor["id"]), self.admin)

    def grant(self):
        for path in ["/normalize", "/normalize/trim", "/normalize/upper"]:
            self.call(self.entry + "delegate", dict(path=path), self.admin)

    def remote(self):
        conn = Remote("http://localhost", self.pub, self.member, self.actor["uuid"])
        conn.call = lambda path, payload=None: self.call(path, payload, self.member)
        return conn

    def test_refuse(self):
        self.call("resources", None, "", 401)
        self.call("users", None, self.member, 403)
        self.call(self.entry + "prepare", {}, self.admin, 403)
        self.call("resources/" + self.ids[-1], None, self.member, 403)
        self.assertEqual(self.call("resources", None, self.member)["items"], [])
        self.review()
        self.call(self.entry + "prepare", {}, self.member, 403)
        self.grant()
        self.call("resources/" + self.ids[0] + "/prepare", {}, self.member, 403)
        self.call(
            self.entry + "delegate",
            dict(path="/normalize/upper", revoke=True),
            self.admin,
        )
        self.call(self.entry + "prepare", {}, self.member, 403)

    def test_exchange(self):
        self.review()
        self.grant()
        conn = self.remote()
        entry = self.call("resources", None, self.member)["items"][0]
        ticket = self.call(self.entry + "prepare", {}, self.member)
        self.call("download", ticket, self.admin, 403)
        raw = self.call("download", ticket, self.member)
        self.call("download", ticket, self.member, 403)
        with self.assertRaises(ValueError):
            Remote("http://localhost", "00" * 32).receive(self.local, raw, entry)
        conn.receive(self.local, raw, entry)
        self.assertEqual(len(self.local.action({"action": "list"})), 1)
        published = self.local.action(dict(action="inspect", **entry))["items"]
        library = self.call("library", None, self.member)["items"]
        name = next(row["owner_name"] for row in library if row["id"] == entry["id"])
        self.assertTrue(name)
        self.assertEqual({p["publisher_name"] for p in published}, {name})
        with self.assertRaises(ValueError):
            self.local.action(dict(action="get", **self.items[0]))
        inputs = {"text": " Hello    world "}
        self.assertEqual(
            conn.run(self.local, entry, inputs, True), {"result": "HELLO WORLD"}
        )
        self.assertEqual(
            conn.run(self.local, entry, inputs, True, True), {"result": "HELLO WORLD"}
        )
        with self.assertRaises(ValueError):
            conn.run(self.local, self.items[0], inputs, True, True)
        with self.assertRaises(ValueError):
            self.local.action(
                dict(action="run", **self.items[0], inputs=inputs, confirmed=True)
            )

    def test_upgrade_legacy_publisher_without_losing_resources(self):
        root = self.local.db.home
        original = self.local.action({"action": "seed"})
        self.local.db.engine.dispose()
        with closing(sqlite3.connect(root / "client.db")) as db:
            db.execute("ALTER TABLE t_local_origin DROP COLUMN publisher_name")
        for _ in range(2):
            reopened = Local(root)
            try:
                self.assertEqual(reopened.action({"action": "list"}), original)
                result = reopened.action(dict(action="inspect", **original[0]))
                self.assertTrue(result["items"])
                self.assertIsNone(result["items"][0]["publisher_name"])
            finally:
                reopened.db.engine.dispose()

    def test_package_failures_are_correlated_and_rollback_ticket(self):
        self.review()
        self.grant()
        with self.assertLogs("server.service.distribution", level="ERROR") as log:
            with patch("server.service.distribution.publish", side_effect=OSError(28, "disk")):
                failure = self.call(self.entry + "prepare", {}, self.member, 503)
            self.assertEqual(failure["code"], "PACKAGE_WRITE")
            ticket = self.call(self.entry + "prepare", {}, self.member)
            package = next((self.app.db.home / "packages").glob("*.zip"))
            data = package.read_bytes()
            package.unlink()
            missing = self.call("download", ticket, self.member, 410)
            self.assertEqual(missing["code"], "PACKAGE_MISSING")
            package.write_bytes(b"broken")
            self.assertEqual(self.call("download", ticket, self.member, 409)["code"], "PACKAGE_CORRUPT")
            with patch.object(Path, "read_bytes", side_effect=PermissionError(13, "denied")):
                self.assertEqual(self.call("download", ticket, self.member, 503)["code"], "PACKAGE_READ")
            package.write_bytes(data)
            self.assertEqual(self.call("download", ticket, self.member), data)
            self.call("download", ticket, self.member, 403)
        persistent = (self.app.db.home / "logs" / "downloads.log").read_text("utf-8")
        self.assertIn(missing["reference"], persistent)
        self.assertIn(missing["reference"], str(log.output))
        for secret in (self.member, ticket["ticket"], str(package)):
            self.assertNotIn(secret, str(log.output))
            self.assertNotIn(secret, persistent)

    def test_unexpected_package_error_has_sanitized_reference(self):
        with self.assertLogs("server.service.distribution", level="ERROR"):
            with patch("server.router.api.redeem", side_effect=RuntimeError("hidden data")):
                failure = self.call("download", {"ticket": "private"}, self.admin, 500)
        log = (self.app.db.home / "logs" / "downloads.log").read_text("utf-8")
        self.assertIn(failure["reference"], log)
        self.assertIn("RuntimeError", log)
        self.assertIn("server.router.api:", log)
        self.assertNotIn("hidden data", log)
        self.assertNotIn("private", log)

    def test_high_risk(self):
        self.review(True)
        self.grant()
        conn = self.remote()
        entry = self.call("resources", None, self.member)["items"][0]
        conn.download(self.local, entry)
        self.assertEqual(
            conn.run(self.local, entry, {"text": "ok"}, True), {"result": "OK"}
        )
        with self.assertRaises(ValueError):
            conn.run(self.local, entry, {}, True, True)

    def test_disable(self):
        self.review()
        self.grant()
        direct = self.call(self.entry + "prepare", {"direct": True}, self.member)
        self.assertTrue(direct.startswith(b"PK"))
        ticket = self.call(self.entry + "prepare", {}, self.member)
        self.call("resources/" + self.ids[0] + "/disable", {}, self.admin)
        self.call("download", ticket, self.member, 403)
        self.call(self.entry + "prepare", {"direct": True}, self.member, 403)
        self.call(self.entry + "permit", {}, self.member, 403)
        with self.app.db.session() as session:
            tickets = session.query(self.app.db.tables["t_download_ticket"]).all()
            self.assertCountEqual(
                [(bool(t.consumed_at), bool(t.revoked_at)) for t in tickets],
                [(True, False), (False, True)],
            )

    def test_direct_download_requires_each_use_of_the_same_dependency(self):
        assistant = self.items[-1]
        node = assistant["nodes"][0]
        other = dict(assistant, version="1.0.1", nodes=[node, dict(node, id="second")])
        vid = self.call("resources", {"items": [other]}, self.admin, 201)["ids"][0]
        self.entry = f"resources/{vid}/"
        self.ids.append(vid)
        self.review()
        self.grant()
        self.call(self.entry + "delegate", {"paths": ["/second", "/second/trim"]}, self.admin)
        request = {"direct": True}
        denied = self.call(self.entry + "prepare", request, self.member, 403)
        self.assertIn("/second/upper", denied["error"])
        self.call(self.entry + "delegate", {"path": "/second/upper"}, self.admin)
        raw = self.call(self.entry + "prepare", request, self.member)
        self.assertEqual(len(self.remote().receive(self.local, raw, other)), 4)

    def test_atomic_batch(self):
        changed = [dict(x, version="2.0.0") for x in self.items[:2]]
        changed[1]["code"] = 'print("never")'
        self.call("resources", dict(items=changed), self.admin, 400)
        self.assertEqual(len(self.call("resources", None, self.admin)["items"]), 4)
        self.assertEqual(len(list(self.app.db.root.iterdir())), 4)

    def test_manage_users(self):
        path = "users/" + self.actor["id"]
        self.call(path, {"is_active": False}, self.member, 403)
        self.call(path, {"role": "admin"}, self.admin, 400)
        users = self.call("users", None, self.admin)["items"]
        admin_id = next(x["id"] for x in users if x["admin"])
        self.call("users/" + admin_id, {"is_active": False}, self.admin, 403)
        changed = self.call(
            path,
            {"display_name": "新姓名", "employee_no": "60001234", "is_active": False},
            self.admin,
        )
        self.assertEqual(changed["employee_no"], "60001234")
        self.call("resources", None, self.member, 403)
        self.call(
            "login", dict(login="worker", password="Unit-test-only.246"), status=403
        )
        self.call(path, {"is_active": True}, self.admin)
        self.call("resources", None, self.member, 403)
        new = self.call("login", dict(login="worker", password="Unit-test-only.246"))
        self.assertEqual(new["user"]["display_name"], "新姓名")

    def test_user_edit_only_invalidates_sessions_and_audits_real_changes(self):
        path = "users/" + self.actor["id"]
        # The editor submits the whole form, even when its normalized values
        # are unchanged. Repeating a status request must also be a no-op.
        unchanged = dict(
            login=" WORKER ", display_name="学员 ", employee_no="", department_id=None
        )
        self.assertEqual(self.call(path, unchanged, self.admin), self.actor)
        self.call(path, {"is_active": True}, self.admin)
        self.assertEqual(self.call("me", token=self.member)["user"], self.actor)
        self.call(path, {"display_name": "新姓名"}, self.admin)
        self.call("me", token=self.member, status=403)
        self.call(path, {"is_active": False}, self.admin)
        self.call(path, {"is_active": False}, self.admin)
        self.call(path, {"employee_no": "007"}, self.admin)
        self.call(path, {"is_active": True}, self.admin)
        with closing(sqlite3.connect(self.app.db.file)) as db:
            events = db.execute(
                "SELECT action_code FROM t_audit_log WHERE target_type='user' "
                "AND target_key=? ORDER BY occurred_at",
                (self.actor["id"],),
            )
            self.assertEqual(
                [event[0] for event in events],
                ["create", "update", "disable", "update", "enable"],
            )

    def test_me_and_logout_revoke_only_current_session(self):
        self.call("me", status=401)
        self.call("me", token="invalid", status=401)
        self.assertEqual(self.call("me", token=self.member)["user"], self.actor)
        other = self.call("login", dict(login="worker", password="Unit-test-only.246"))
        self.assertNotEqual(other["token"], self.member)
        self.call("logout", {}, self.member)
        self.call("me", token=self.member, status=401)
        self.call("resources", token=self.member, status=401)
        self.call("me", token=other["token"])
        self.call("users", token=self.admin)

    def test_login_rename_and_reset(self):
        path = "users/" + self.actor["id"]
        creds = dict(login="worker", password="Unit-test-only.246")
        self.call(path, {"login": " admin "}, self.admin, 409)
        renamed = self.call(path, {"login": " Worker.2 "}, self.admin)
        self.assertEqual(renamed["login"], "worker.2")
        self.assertEqual(renamed["uuid"], self.actor["uuid"])
        self.call("me", token=self.member, status=403)
        self.call("login", creds, status=403)
        creds["login"] = "WORKER.2"
        token = self.call("login", creds)["token"]
        reset = {"password": "replacement-password"}
        self.call(path + "/password", reset, token, 403)
        self.call(path + "/password", {"password": "short"}, self.admin, 400)
        self.call("me", token=token)
        self.call(path + "/password", reset, self.admin)
        self.call("me", token=token, status=403)
        self.call("login", creds, status=403)
        self.call("login", {**creds, **reset})
        listing = self.call("users", token=self.admin)
        for u in listing["items"]:
            self.assertFalse({"password", "password_hash", "token"} & set(u))

    def test_admin_protection_and_password_rotation(self):
        admin = self.call("me", token=self.admin)["user"]
        path = "users/" + admin["id"]
        self.call(path, token=self.admin, method="DELETE", status=403)
        self.call(path, {"login": "renamed"}, self.admin, 403)
        new = {"password": "New-admin-password"}
        self.call(path + "/password", new, self.admin)
        self.call("me", token=self.admin, status=403)
        session = self.call("login", {"login": admin["login"], **new})
        self.call("users", token=session["token"])

    def test_delete_recreate_preserves_history_not_access(self):
        self.review()
        path = "users/" + self.actor["id"]
        self.call(path, token=self.member, method="DELETE", status=403)
        original = self.call("resources", token=self.member)["items"]
        self.assertTrue(original)
        step = dict(self.items[0], uuid="aa1c0515-a29c-4cde-a2f9-476c94474f65")
        vid = self.call("resources", dict(items=[step]), self.member, 201)["ids"][0]
        self.call(path, {"employee_no": "007"}, self.admin)
        creds = dict(login="worker", password="Unit-test-only.246")
        active = self.call("login", creds)["token"]
        self.call(path, token=self.admin, method="DELETE")
        self.call("me", token=active, status=403)
        self.call("login", creds, status=403)
        self.call(path, {"is_active": True}, self.admin, 400)
        self.call(path + "/password", {"password": "new-password"}, self.admin, 400)
        self.call(self.entry + "share", dict(user_id=self.actor["id"]), self.admin, 403)
        self.assertEqual(len(self.call("users", token=self.admin)["items"]), 1)
        self.call(
            "users",
            dict(**creds, display_name="新用户", employee_no="007"),
            self.admin,
            201,
        )
        other = self.call("login", creds)
        self.assertNotEqual(other["user"]["uuid"], self.actor["uuid"])
        self.assertEqual(self.call("resources", token=other["token"])["items"], [])
        self.assertEqual(self.call("resources/" + vid, token=self.admin)["spec"], step)
        with closing(sqlite3.connect(self.app.db.file)) as db:
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertTrue(
                db.execute(
                    "SELECT 1 FROM t_audit_log WHERE actor_id=? AND action_code='login'",
                    (self.actor["id"],),
                ).fetchone()
            )

    def test_create_validation_and_permissions(self):
        body = dict(login="worker3", password="Unit-test-only.369", display_name="学员")
        self.call("users", body, self.member, 403)
        for invalid in [
            {"admin": True},
            {"role": "admin"},
            {"is_active": "false"},
            {"login": "a b"},
            {"password": "        "},
            {"display_name": " "},
        ]:
            self.call("users", {**body, **invalid}, self.admin, 400)
        added = self.call("users", dict(body, employee_no="005"), self.admin, 201)
        self.assertFalse(added["admin"])
        self.call("users", dict(body, login="WORKER3"), self.admin, 409)
        self.call(
            "users", dict(body, login="worker4", employee_no="005"), self.admin, 409
        )

    def test_v12_user_upgrade_is_idempotent(self):
        from server.database.models import ServerDatabase

        self.app.db.engine.dispose()
        path = self.app.db.file
        with closing(sqlite3.connect(path)) as db:
            db.execute("ALTER TABLE t_user DROP COLUMN deleted_at")
        for _ in range(2):
            ServerDatabase(path.parent).engine.dispose()
        self.assertEqual(self.call("me", token=self.member)["user"], self.actor)
        self.assertEqual(len(self.call("resources", token=self.admin)["items"]), 4)

    def test_concurrent_redeem(self):
        from concurrent.futures import ThreadPoolExecutor

        self.review()
        self.grant()
        ticket = self.call(self.entry + "prepare", {}, self.member)

        def redeem(_):
            with self.app.test_client() as c:
                response = c.post(
                    "/api/download",
                    json=ticket,
                    headers={"Authorization": "Bearer " + self.member},
                )
                return response.status_code

        with ThreadPoolExecutor(4) as pool:
            self.assertCountEqual(pool.map(redeem, range(4)), [200, 403, 403, 403])

    def test_revocation(self):
        self.review()
        self.grant()
        entry = self.call("resources", None, self.member)["items"][0]
        conn = self.remote()
        conn.download(self.local, entry)
        conn.run(self.local, entry, {"text": "hello"}, True)
        issued = self.call(self.entry + "prepare", {}, self.member)
        self.call(
            self.entry + "share",
            dict(user_id=self.actor["id"], revoke=True),
            self.admin,
        )
        self.call("download", issued, self.member)
        self.call(self.entry + "prepare", {}, self.member, 403)

        def refused(*a):
            raise ValueError("权限已撤销")

        conn.call = refused
        with self.assertRaisesRegex(ValueError, "权限已撤销"):
            conn.run(self.local, entry, {"text": "hello"}, True)
        with self.assertRaisesRegex(ValueError, "离线许可无效"):
            conn.run(self.local, entry, {"text": "hello"}, True, True)

    def test_reimport_identical_keeps_local_owner(self):
        self.local.action({"action": "seed"})
        self.review()
        self.grant()
        conn = self.remote()
        entry = self.call("resources", None, self.member)["items"][0]
        conn.download(self.local, entry)
        conn.download(self.local, entry)
        catalog = self.local.action({"action": "list"})
        self.assertEqual(len(catalog), 4)
        self.assertTrue(
            all(
                x["origin"] == "local" and x["owner"] == self.local.owner
                for x in catalog
            )
        )
