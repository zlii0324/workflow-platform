import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from client.cli import Local
from client.sync import Remote
from server.app import create_app
from shared.demo import examples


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

    def call(self, path, data=None, token="", status=200):
        resp = self.c.open(
            "/api/" + path,
            method="GET" if data is None else "POST",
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
        ticket = self.call(self.entry + "prepare", {}, self.member)
        self.call("resources/" + self.ids[0] + "/disable", {}, self.admin)
        self.call("download", ticket, self.member, 403)
        self.call(self.entry + "permit", {}, self.member, 403)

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
