"""Organization and recipient scoping with a disposable SQLite store."""

import os
import tempfile
import unittest
from unittest.mock import patch

from sqlalchemy import event

from client.demos.title import examples
from server.app import create_app
from server.repository.unit import Unit


class DepartmentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.password = "test.organization.001"
        with patch.dict(
            os.environ, WF_ADMIN="admin", WF_ENV="dev", PYTHON_DOTENV_DISABLED="1"
        ):
            self.app = create_app(tmp.name, self.password)
        self.addCleanup(self.app.db.engine.dispose)
        self.client = self.app.test_client()
        self.admin = self.login("admin")
        self.root = self.create("quality")
        self.sub = self.create("inspection", self.root)
        self.other = self.create("support")

    def request(self, path, data=None, *, token=None, status=200, method=None):
        result = self.client.open(
            "/api/" + path,
            method=method or ("GET" if data is None else "POST"),
            headers={
                "Authorization": "Bearer " + (self.admin if token is None else token)
            },
            json=data,
        )
        self.assertEqual(result.status_code, status, result.json)
        return result.json

    def login(self, name):
        return self.request(
            "login", dict(login=name, password=self.password), token=""
        )["token"]

    def create(self, code, parent_id=None):
        return self.request(
            "departments",
            dict(code=code, name=code.title(), parent_id=parent_id),
            status=201,
        )["id"]

    def member(self, name, department_id=None, employee_no=None):
        return self.request(
            "users",
            dict(
                login=name,
                display_name=name,
                password=self.password,
                department_id=department_id,
                employee_no=employee_no,
            ),
            status=201,
        )

    def test_user_list_reads_permissions_in_bulk(self):
        def listing():
            queries = []

            def count(conn, cursor, statement, *args):
                queries.append(statement)

            engine = self.app.db.engine
            event.listen(engine, "before_cursor_execute", count)
            try:
                items = self.request("users")["items"]
            finally:
                event.remove(engine, "before_cursor_execute", count)
            return len(queries), {u["login"]: u["admin"] for u in items}

        initial, roles = listing()
        self.assertEqual(roles, {"admin": True})
        self.member("primary", self.root)
        self.member("secondary", self.sub)
        self.assertEqual(
            listing(),
            (initial, {"admin": True, "primary": False, "secondary": False}),
        )

    def test_two_levels_and_restricted_deletion(self):
        root = "departments/" + self.root
        sub = "departments/" + self.sub
        self.request("departments", dict(name="unique", code="quality"), status=400)
        self.request("departments", dict(name="Quality", code="new"), status=400)
        self.request(
            "departments",
            dict(name="third-level", code="L3", parent_id=self.sub),
            status=400,
        )
        self.request(sub, dict(parent_id=self.sub), status=400)
        self.request(root, dict(parent_id=self.other), status=400)
        self.request(root, method="DELETE", status=400)
        self.request(root, dict(is_active=False), status=400)
        moved = self.request(
            sub, dict(parent_id=self.other, name="Incoming", code="iqc")
        )
        self.assertEqual(
            (moved["name"], moved["code"], moved["parent_id"]),
            ("Incoming", "IQC", self.other),
        )
        self.request(root, method="DELETE")
        self.assertEqual(len(self.request("departments")["items"]), 2)
        with self.app.db.session() as s:
            actions = Unit(self.app.db, s).find(
                "audit_log", target_type="department", target_key=self.root
            )
            self.assertCountEqual(
                [r.action_code for r in actions], ["create", "delete"]
            )

    def test_membership_filter_move_disable_and_clear(self):
        staff = self.member("staff", self.sub, "001")
        manager = self.member("supervisor", self.root)

        def filtered(d):
            return {u["id"] for u in self.request("users?department_id=" + d)["items"]}

        self.assertEqual(filtered(self.root), {staff["id"], manager["id"]})
        self.assertEqual(filtered(self.sub), {staff["id"]})
        self.request("departments/" + self.sub, method="DELETE", status=400)
        self.request("departments/" + self.sub, dict(is_active=False))
        self.request("users/" + manager["id"], dict(department_id=self.sub), status=400)
        self.request(
            "users/" + manager["id"], dict(department_id="missing"), status=400
        )
        self.assertTrue(self.login("staff"))
        self.request("users/" + staff["id"], dict(department_id=self.other))
        self.assertEqual(filtered(self.other), {staff["id"]})
        self.request("users/" + staff["id"], dict(department_id=None))
        self.assertEqual(filtered(self.other), set())
        self.request("departments/" + self.sub, method="DELETE")

    def test_directory_access_and_snapshot_shares(self):
        viewer = self.member("reader", self.sub, "006")
        self.member("owner", self.root)
        self.member("direct", self.root, "005")
        outsider = self.member("outside", self.other, "007")
        token = self.login("owner")
        self.request("departments", token=token, status=403)
        self.request(
            "departments", dict(code="bad", name="bad"), token=token, status=403
        )
        self.request(
            "departments/" + self.root, method="DELETE", token=token, status=403
        )
        self.request(
            "users/" + viewer["id"],
            dict(department_id=self.other),
            token=token,
            status=403,
        )
        vid = self.request(
            "resources", dict(items=examples()[:1]), token=token, status=201
        )["ids"][0]
        base = "resources/" + vid + "/"

        def lookup(department, *, as_user=token, status=200, **filters):
            return self.request(
                base + "recipients",
                dict(query=dict(department_id=department, **filters)),
                token=as_user,
                status=status,
            )

        lookup(self.root, status=403)
        self.assertNotIn("departments", self.request(base + "access", token=token))
        self.request(base + "review", dict(approved=True))
        org = self.request(base + "access", token=token)["departments"]
        self.assertEqual({d["id"] for d in org}, {self.root, self.sub, self.other})
        self.assertTrue(all(set(d) == {"id", "name", "parent_id"} for d in org))
        self.assertEqual(
            {u["login"] for u in lookup(self.root)["items"]}, {"reader", "direct"}
        )
        self.assertEqual(
            [u["login"] for u in lookup(self.root, search="006,007")["items"]],
            ["reader"],
        )
        self.assertEqual(lookup(self.root, offset=2)["items"], [])
        lookup(None, status=400)
        lookup(self.sub, offset=-1, status=400)
        selected = [u["id"] for u in lookup(self.sub)["items"]]
        self.assertEqual(selected, [viewer["id"]])
        self.request(base + "share", dict(user_ids=selected, revoke=False), token=token)
        lookup(self.sub, as_user=self.login("reader"), status=403)
        self.request("users/" + viewer["id"], dict(department_id=self.other))
        self.request("users/" + outsider["id"], dict(department_id=self.sub))
        self.assertEqual([u["id"] for u in lookup(self.sub)["items"]], [outsider["id"]])
        self.assertEqual(
            [u["id"] for u in self.request(base + "access", token=token)["recipients"]],
            selected,
        )
        self.assertTrue(self.request("resources", token=self.login("reader"))["items"])
        self.assertFalse(
            self.request("resources", token=self.login("outside"))["items"]
        )
        self.request("users/" + outsider["id"], dict(is_active=False))
        self.assertFalse(lookup(self.sub)["items"])
        self.request("departments/" + self.sub, dict(is_active=False))
        lookup(self.sub, status=400)
