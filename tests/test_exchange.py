"""Desktop actions over a real loopback server, using disposable accounts and stores."""

import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from werkzeug.serving import WSGIRequestHandler, make_server

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.exchange import summary
from client.engine.sync import Remote
from server.app import create_app
from shared.protocol import key


class Quiet(WSGIRequestHandler):
    def log_request(self, *args, **kwargs):
        pass


class ExchangeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        pwd = "test.temporary.123"
        with patch.dict(
            os.environ, WF_ADMIN="admin", WF_ENV="dev", PYTHON_DOTENV_DISABLED="1"
        ):
            self.app = create_app(root / "server", pwd)
        self.addCleanup(self.app.db.engine.dispose)
        listener = make_server("127.0.0.1", 0, self.app, request_handler=Quiet)
        thread = Thread(target=listener.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(listener.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(listener.shutdown)
        self.url = f"http://127.0.0.1:{listener.server_port}"
        admin = Remote(self.url, "")
        login = admin.call("login", dict(login="admin", password=pwd))
        self.pub = login["public_key"]
        self.admin = Remote(self.url, self.pub, login["token"], login["user"]["uuid"])
        self.local = {}
        self.connections = {}
        self.user = {}
        for name, no in [("author", "005"), ("reader", "006")]:
            user = self.admin.call(
                "users",
                dict(
                    login=name, display_name=name.title(), employee_no=no, password=pwd
                ),
            )
            self.user[name] = user
            conn = Remote(self.url, self.pub).login(name, pwd)
            self.connections[name] = dict(
                url=self.url,
                public_key=self.pub,
                token=conn.token,
                account=conn.account,
            )
            self.local[name] = Local(root / name)
            self.addCleanup(self.local[name].db.engine.dispose)
        self.items = examples()
        self.root = {
            "uuid": self.items[-1]["uuid"],
            "version": self.items[-1]["version"],
        }
        self.local["author"].action({"action": "seed"})

    def action(self, name, action, offline=False, **args):
        req = dict(
            action=action,
            connection=dict(self.connections[name], offline=offline),
            **args,
        )
        return self.local[name].action(req)

    def publish(self, ref):
        checks = self.action("author", "preflight", **ref)["items"]
        selected = [
            {k: r[k] for k in ("uuid", "version", "hash")}
            for r in checks
            if r["status"] == "missing"
        ]
        return self.action("author", "upload", selected=selected, **ref)

    def approve(self):
        for row in self.admin.call("resources")["items"]:
            if row["review"] == "pending":
                self.admin.call(
                    "resources/" + row["id"] + "/review", {"approved": True}
                )

    def test_file_fields_share_the_schema_not_runtime_values(self):
        step = self.items[0]
        step["version"] = "1.1.0"
        step["input_schema"]["properties"]["text"].update(
            format="file", accept=[".csv"]
        )
        step["output_schema"]["properties"]["result"].update(
            format="file", accept=[".csv"]
        )
        step["code"] = (
            'def execute(inputs, context):\n    return {"result": inputs["text"]}'
        )
        ref = {k: step[k] for k in self.root}
        self.action("author", "save", spec=step)
        for name in ("author", "reader"):
            path = str(self.local[name].db.home / (name + "-private.csv"))
            sent = []
            request = Remote.call

            def observe(conn, endpoint, payload=None):
                sent.append((endpoint, payload))
                return request(conn, endpoint, payload)

            with patch.object(Remote, "call", observe):
                self.assertEqual(
                    self.action(
                        name, "run", inputs={"text": path}, confirmed=True, **ref
                    ),
                    {"result": path},
                )
                if name == "author":
                    vid = self.publish(ref)["id"]
                    self.approve()
                    self.action(
                        name,
                        "share",
                        id=vid,
                        user_ids=[self.user["reader"]["id"]],
                        revoke=False,
                    )
                    self.action("reader", "download", id=vid)
            self.assertNotIn("-private.csv", json.dumps(sent))
        self.assertEqual(self.action("reader", "get", **ref), step)

    def test_preview_selection_reuse_and_conflicts(self):
        sent = []
        real = Remote.call

        def observe(conn, path, payload=None):
            sent.append((path, payload))
            return real(conn, path, payload)

        with patch.object(Remote, "call", observe):
            self.publish({k: self.items[0][k] for k in self.root})
            rows = self.action("author", "preflight", **self.root)["items"]
            self.assertEqual([r["status"] for r in rows], ["reuse"] + ["missing"] * 3)
            self.assertTrue(rows[-1]["root"])
            for selected in ([], [dict(self.root, hash="0" * 64)]):
                with self.assertRaisesRegex(ValueError, "缺失"):
                    self.action("author", "upload", selected=selected, **self.root)
            result = self.publish(self.root)
            self.assertEqual((result["uploaded"], result["reused"]), (3, 1))
        for path, body in sent:
            if path == "resources/preflight":
                self.assertTrue(
                    all(
                        set(row) == {"uuid", "version", "kind", "hash"}
                        for row in body["items"]
                    )
                )
        writes = [body for path, body in sent if path == "resources"]
        self.assertEqual(len(writes), 2)
        self.assertEqual(writes[1]["items"], self.items[1:])
        self.assertEqual(self.publish(self.root)["uploaded"], 0)
        manifest = [dict(summary(self.items[0]), hash="f" * 64)]
        self.assertEqual(
            self.admin.call("resources/preflight", dict(items=manifest))["items"][0][
                "status"
            ],
            "conflict",
        )
        self.local["reader"].action({"action": "seed"})
        statuses = self.action("reader", "preflight", **self.root)["items"]
        self.assertTrue(all(row["status"] == "forbidden" for row in statuses))

    def test_owner_paths_verified_download_and_revocation(self):
        vid = self.publish(self.root)["id"]
        self.assertEqual(self.action("reader", "library"), [])
        self.approve()
        users = self.action("author", "recipients", id=vid, query="006，notfound")
        self.assertEqual(len(users), 1)
        self.assertEqual(set(users[0]), {"id", "employee_no", "login", "display_name"})
        ids = [users[0]["id"]]
        with self.assertRaises(ValueError):
            self.action(
                "author", "share", id=vid, user_ids=ids + ["unknown"], revoke=False
            )
        self.assertEqual(self.action("reader", "library"), [])
        info = self.action("author", "share", id=vid, user_ids=ids, revoke=False)
        self.assertEqual(info["recipients"], users)
        paths = [row["path"] for row in info["paths"]]
        self.assertEqual(len(paths), 3)
        self.assertEqual(len(self.action("reader", "library")), 1)
        self.assertEqual(
            self.action("reader", "access", id=vid), dict(paths=[], recipients=[])
        )
        for op, fields in [
            ("share", dict(user_ids=ids, revoke=False)),
            ("recipients", dict(query="005")),
            ("delegate", dict(paths=paths, revoke=False)),
            ("download", {}),
        ]:
            with self.assertRaisesRegex(ValueError, "403"):
                self.action("reader", op, id=vid, **fields)
        self.action("author", "delegate", id=vid, paths=paths, revoke=False)
        for _ in range(2):
            self.assertEqual(self.action("reader", "download", id=vid), dict(count=4))
        self.assertTrue(self.action("reader", "library")[0]["downloaded"])
        self.assertEqual(len(self.action("reader", "list")), 1)
        self.assertFalse((self.local["reader"].db.home / "logs").exists())
        items = self.action("reader", "inspect", **self.root)["items"]
        self.assertTrue(
            all(
                item["publisher"] == self.user["author"]["uuid"] and "code" not in item
                for item in items
            )
        )
        self.assertEqual(len(items), 4)
        with self.assertRaises(ValueError):
            self.action(
                "reader", "inspect", uuid=self.items[0]["uuid"], version="1.0.0"
            )
        events = []
        run = dict(
            self.root,
            inputs={"text": " shared  text "},
            confirmed=True,
            _on_event=events.append,
        )
        for offline in (False, True):
            self.assertEqual(
                self.action("reader", "run", offline=offline, **run),
                {"result": "SHARED TEXT"},
            )
        self.assertTrue(events)
        self.action("author", "delegate", id=vid, paths=paths[:1], revoke=True)
        with self.assertRaisesRegex(ValueError, "缺少依赖授权"):
            self.action("reader", "run", **run)
        with self.assertRaisesRegex(ValueError, "离线许可无效"):
            self.action("reader", "run", offline=True, **run)
        self.action("author", "share", id=vid, user_ids=ids, revoke=True)
        self.assertEqual(self.action("reader", "library"), [])
        self.assertEqual(self.action("reader", "list"), [])
        self.assertNotIn(self.connections["reader"]["token"], json.dumps(events))

    def test_mixed_owners_can_only_delegate_their_own_paths(self):
        # A shared step is referenced without uploading its bytes a second time.
        step_id = self.publish({k: self.items[0][k] for k in self.root})["id"]
        self.approve()
        self.action(
            "author",
            "share",
            id=step_id,
            user_ids=[self.user["reader"]["id"]],
            revoke=False,
        )
        self.local["reader"].action({"action": "seed"})
        body = self.action("reader", "preflight", **self.root)
        self.assertEqual(body["items"][0]["status"], "reuse")
        selected = [
            {k: row[k] for k in ("uuid", "version", "hash")}
            for row in body["items"][1:]
        ]
        result = self.action("reader", "upload", selected=selected, **self.root)
        self.assertEqual(result["reused"], 1)
        vid = result["id"]
        self.approve()
        self.action(
            "reader",
            "share",
            id=vid,
            user_ids=[self.user["author"]["id"]],
            revoke=False,
        )
        with self.assertRaisesRegex(ValueError, "仅依赖所有者"):
            self.action(
                "reader",
                "delegate",
                id=vid,
                paths=["/normalize", "/normalize/trim"],
                revoke=False,
            )
        self.assertFalse(
            any(
                row["granted"]
                for row in self.action("reader", "access", id=vid)["paths"]
            )
        )
        info = self.action("author", "access", id=vid)
        self.assertEqual([row["path"] for row in info["paths"]], ["/normalize/trim"])
        granted = self.action(
            "author", "delegate", id=vid, paths=["/normalize/trim"], revoke=False
        )
        self.assertTrue(granted["paths"][0]["granted"])
        revoked = self.action(
            "author", "delegate", id=vid, paths=["/normalize/trim"], revoke=True
        )
        self.assertFalse(revoked["paths"][0]["granted"])

    def test_package_paths_and_dependency_integrity(self):
        root = self.publish(self.root)["id"]
        self.approve()
        ticket = self.admin.call("resources/" + root + "/prepare", {})
        raw = self.admin.call("download", {"ticket": ticket["ticket"]})
        for path in ("../outside", "0/requirements.txt"):
            target = io.BytesIO()
            with (
                zipfile.ZipFile(io.BytesIO(raw)) as original,
                zipfile.ZipFile(target, "w") as altered,
            ):
                for file in original.namelist():
                    if file != path:
                        altered.writestr(file, original.read(file))
                altered.writestr(path, "extra")
            with self.assertRaises(ValueError):
                self.admin.receive(self.local["reader"], target.getvalue(), self.root)
        self.assertEqual(self.action("reader", "list"), [])

    def test_atomic_closure_and_requirement_conflict(self):
        a, b, w, _ = self.items
        for items in [
            [a, b],
            [
                dict(a, dependencies=[dict(name="test-lib", version="1")]),
                dict(b, dependencies=[dict(name="Test_Lib", version="2")]),
                w,
            ],
        ]:
            body = dict(items=items, manifest=list(map(summary, items)))
            with self.assertRaises(ValueError):
                self.admin.call("resources", body)
            self.assertEqual(self.admin.call("resources")["items"], [])
            self.assertEqual(list(self.app.db.root.iterdir()), [])
