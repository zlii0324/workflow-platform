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

from sqlalchemy import event
from werkzeug.serving import WSGIRequestHandler, make_server

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.exchange import summary
from client.engine.sync import Remote
from server.app import create_app
from shared.database import now, uid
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

    def test_category_groups_across_types_and_survives_shared_download(self):
        category = "报表  汇总"
        labels = [category, " " + category, category, category + " "]
        ref = dict(self.root, version="2.0.0")
        for spec, label in zip(self.items, labels):
            spec.update(category=label, version=ref["version"])
            for node in spec.get("nodes", []):
                node["version"] = ref["version"]
            self.action("author", "save", spec=spec)

        vid = self.publish(ref)["id"]
        expected = {s["uuid"]: category for s in self.items}
        for rows in (self.action("author", "list"), self.admin.call("resources")["items"],
                     self.action("author", "library")):
            self.assertEqual({r["uuid"]: r["category"] for r in rows}, expected)
        db = self.app.db
        with db.session() as session:
            self.assertEqual(session.query(db.tables["t_category"]).one().code, category)

        self.approve()
        info = self.action("author", "share", id=vid, user_ids=[self.user["reader"]["id"]], revoke=False)
        self.action("author", "delegate", id=vid, paths=[p["path"] for p in info["paths"]], revoke=False)
        self.action("reader", "download", id=vid)
        # Grouping grants no visibility to dependency-only resources.
        for action in ("library", "list"):
            row, = self.action("reader", action)
            self.assertEqual((row["uuid"], row["category"]), (ref["uuid"], category))
        self.assertEqual(self.action("reader", "get", **ref), self.items[-1])
        self.assertEqual(self.publish(ref)["uploaded"], 0)

        # Imported dependencies still reference this group. They must not
        # repopulate a selector or alter the signed root and its execution grant.
        reader = self.local["reader"]
        cleared = reader.action(dict(action="categoryDelete", name=category, expected=[ref]))
        self.assertEqual(cleared["categories"], [])
        row, = cleared["items"]
        self.assertEqual(row["category"], "general")
        self.assertEqual(self.action("reader", "get", **ref), self.items[-1])
        remote, = self.action("reader", "library")
        self.assertEqual(remote["category"], category)
        self.assertTrue(remote["downloaded"])

        # A local edit can be published again under fresh versions. The
        # existing server versions are unchanged for other accounts.
        refs = [dict(uuid=s["uuid"], version=s["version"]) for s in self.items]
        cleared = self.local["author"].action(dict(
            action="categoryDelete", name=category, expected=refs,
        ))
        self.assertEqual(cleared["categories"], [])
        self.assertEqual(self.publish(dict(ref, version="2.0.1"))["uploaded"], 4)
        remote, = self.action("reader", "library")
        self.assertEqual((remote["version"], remote["category"]), ("2.0.0", category))

    def test_resource_visibility_is_batched_and_uses_latest_review_and_hash(self):
        author = Remote(**self.connections["author"])
        reader = Remote(**self.connections["reader"])
        db = self.app.db

        def listing(account):
            queries = []

            def count(conn, cursor, statement, *args):
                if statement.startswith("SELECT"):
                    queries.append(statement)

            event.listen(db.engine, "before_cursor_execute", count)
            try:
                rows = account.call("resources")["items"]
                return {r["id"]: r["review"] for r in rows}, len(queries)
            finally:
                event.remove(db.engine, "before_cursor_execute", count)

        step = self.items[0]
        first = author.call("resources", dict(items=[step]))["ids"][0]
        self.approve()
        self.admin.call(f"resources/{first}/share", dict(user_id=self.user["reader"]["id"]))
        initial, count = listing(reader)
        self.assertEqual(initial, {first: "approved"})
        self.assertGreater(count, 0)

        # Different states for the same resource, plus an unrelated approved step.
        items = [dict(step, version=f"1.0.{i}") for i in range(1, 7)] + [self.items[1]]
        second, disabled, stale, pending, rejected, unreviewed, other = author.call(
            "resources", dict(items=items)
        )["ids"]
        self.admin.call(f"resources/{rejected}/review", dict(approved=False))
        self.approve()
        self.admin.call(f"resources/{disabled}/disable", {})
        with db.session(write=True) as session:
            review = db.tables["t_review"]
            session.query(review).filter_by(version_id=stale).one().reviewed_hash = "0" * 64
            session.query(review).filter_by(version_id=unreviewed).delete()
            session.add(review(
                id=uid(), version_id=pending, round_no=2, status="pending",
                submitted_by=self.user["author"]["id"], created_at=now(),
            ))

        visible, expanded_count = listing(reader)
        self.assertEqual(visible, {first: "approved", second: "approved"})
        self.assertEqual(expanded_count, count)
        for privileged in (author, self.admin):
            self.assertEqual(listing(privileged)[0], {
                first: "approved", second: "approved", disabled: "approved",
                stale: "approved", pending: "pending", rejected: "rejected",
                unreviewed: "unreviewed", other: "approved",
            })

    def test_resource_wide_grants_recheck_the_selected_version_and_account(self):
        step = self.items[0]
        vid = self.publish({k: step[k] for k in self.root})["id"]
        self.approve()
        endpoint = f"resources/{vid}/share"
        target = dict(user_id=self.user["reader"]["id"])
        for _ in range(2):
            self.admin.call(endpoint, target)
        access = self.action("author", "access", id=vid)
        self.assertEqual([p["id"] for p in access["recipients"]], [target["user_id"]])

        # A grant on the approved version must not make a later review optional.
        next_step = dict(step, version="1.1.0")
        self.action("author", "save", spec=next_step)
        next_vid = self.publish({k: next_step[k] for k in self.root})["id"]
        for status in ("pending", "rejected"):
            if status == "rejected":
                self.admin.call(f"resources/{next_vid}/review", dict(approved=False))
            with self.subTest(status=status), self.assertRaisesRegex(ValueError, "403.*审核"):
                self.admin.call(f"resources/{next_vid}/share", target)
        self.assertEqual([r["id"] for r in self.action("reader", "library")], [vid])

        self.admin.call("users/" + target["user_id"], dict(is_active=False))
        with self.assertRaisesRegex(ValueError, "403.*停用"):
            self.admin.call(endpoint, target)
        # Revocation remains possible from a disabled version and for disabled users.
        self.admin.call(f"resources/{next_vid}/disable", {})
        for _ in range(2):
            self.admin.call(f"resources/{next_vid}/share", dict(target, revoke=True))
        self.assertEqual(self.action("author", "access", id=vid)["recipients"], [])

    def test_cannot_grant_to_the_resource_owner_via_single_user_api(self):
        vid = self.publish(self.root)["id"]
        self.approve()
        with self.assertRaisesRegex(ValueError, "400.*所有者"):
            self.admin.call(f"resources/{vid}/share", dict(user_id=self.user["author"]["id"]))
        self.assertEqual(self.action("author", "access", id=vid)["recipients"], [])

    def test_remove_download_keeps_other_signed_packages_and_server_grants(self):
        bot = self.publish(self.root)["id"]
        self.approve()
        step = {k: self.items[0][k] for k in self.root}
        users = [self.user["reader"]["id"]]
        info = self.action("author", "share", id=bot, user_ids=users, revoke=False)
        self.action("author", "delegate", id=bot, paths=[p["path"] for p in info["paths"]], revoke=False)
        self.action("reader", "download", id=bot)
        with self.assertRaisesRegex(ValueError, "不可见"):
            self.action("reader", "resourceDelete", **step)  # Dependency-only.
        sid = self.publish(step)["id"]
        self.action("author", "share", id=sid, user_ids=users, revoke=False)
        self.action("reader", "download", id=sid)
        self.action("reader", "run", **step, inputs={"text": " test "}, confirmed=True)
        self.action("reader", "resourceDelete", **step)
        self.assertEqual([key(r) for r in self.action("reader", "list")], [key(self.root)])
        with self.assertRaises(ValueError):
            self.action("reader", "run", **step, inputs={}, confirmed=True, offline=True)
        result = self.action("reader", "run", **self.root, inputs={"text": " test "}, confirmed=True)
        self.assertEqual(result, {"result": "TEST"})
        self.action("reader", "resourceDelete", **self.root)
        self.assertEqual(self.action("reader", "list"), [])
        self.assertEqual({r["id"]: r["downloaded"] for r in self.action("reader", "library")},
                         {bot: False, sid: False})
        db = self.local["reader"].db
        with db.session() as s:
            transfer = db.tables["t_resource_transfer"]
            self.assertIsNone(s.query(transfer).filter_by(resource_uuid=self.root["uuid"]).one().local_version_id)
            self.assertFalse(s.query(db.tables["t_execution_permit"]).count())
        self.assertFalse(list((db.home / "proofs").glob("*.json")))
        self.action("reader", "download", id=bot)
        self.assertEqual(self.action("reader", "get", **self.root), self.items[-1])

    def test_direct_download_survives_unavailable_package_storage(self):
        vid = self.publish(self.root)["id"]
        self.approve()
        target = dict(id=vid, **self.root)
        users = [self.user["reader"]["id"]]
        info = self.action("author", "share", id=vid, user_ids=users, revoke=False)
        with self.assertRaisesRegex(ValueError, "403.*依赖授权"):
            self.action("reader", "download", **target)
        self.action("author", "delegate", id=vid, paths=[p["path"] for p in info["paths"]], revoke=False)

        # Reproduce PACKAGE_WRITE with a real loopback server and an unusable
        # temporary package directory. The signed source files are still intact.
        directory = self.app.db.home / "packages"
        directory.write_bytes(b"not a directory")
        endpoint = f"resources/{vid}/prepare"
        reader = Remote(**self.connections["reader"])
        with self.assertLogs("server.service.distribution", level="ERROR"):
            with self.assertRaisesRegex(ValueError, "503.*PACKAGE_WRITE"):
                reader.call(endpoint, {})
        calls = []
        request = Remote.call

        def observe(conn, path, payload=None):
            calls.append(path)
            return request(conn, path, payload)

        with patch.object(Remote, "call", observe):
            self.assertEqual(self.action("reader", "download", **target), {"count": 4})
        self.assertEqual(calls, [endpoint])
        self.assertEqual(directory.read_bytes(), b"not a directory")
        self.assertTrue(self.action("reader", "library")[0]["downloaded"])
        db = self.app.db
        with db.session() as session:
            dist = session.query(db.tables["t_distribution"]).one()
            self.assertIsNone(dist.package_key)
            ticket = session.query(db.tables["t_download_ticket"]).one()
            self.assertIsNotNone(ticket.consumed_at)
            actions = session.query(db.tables["t_audit_log"]).filter_by(target_key=dist.id)
            self.assertCountEqual([item.action_code for item in actions], ["package", "download"])
        with self.assertRaisesRegex(ValueError, "403"):
            reader.call("download", {"ticket": ticket.ticket_uuid})
        with self.assertRaisesRegex(ValueError, "下载目标不匹配"):
            self.action("reader", "download", **dict(target, version="9.9.9"))
        self.action("author", "share", id=vid, user_ids=users, revoke=True)
        with self.assertRaisesRegex(ValueError, "403"):
            self.action("reader", "download", **target)

    def test_direct_client_accepts_legacy_ticket_and_reports_database_failure(self):
        from sqlalchemy.exc import OperationalError
        from server.service.distribution import prepare

        vid = self.publish(self.root)["id"]
        self.approve()
        with patch("server.router.api.prepare", side_effect=lambda *args, **kw: prepare(*args)):
            self.assertEqual(self.action("author", "download", id=vid, **self.root), {"count": 4})
        failure = OperationalError("private", {}, Exception(1205, "private"))
        with patch("server.router.api.prepare", side_effect=failure) as call:
            with self.assertLogs(level="ERROR") as logs:
                with self.assertRaisesRegex(ValueError, r"申请执行包失败 503.*PACKAGE_DB · [a-f0-9-]{12}") as error:
                    self.action("author", "download", id=vid, **self.root)
        self.assertEqual(call.call_count, 1)
        self.assertNotIn("private", str(logs.output))
        log = (self.app.db.home / "logs/downloads.log").read_text("utf-8")
        self.assertIn(str(error.exception).split(" · ")[-1].rstrip("）"), log)
        self.assertIn("db_code=1205", log)
        self.assertNotIn("private", log)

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

    def test_shared_assistant_preserves_and_executes_regex_condition(self):
        spec = dict(self.items[-1], version="1.1.0")
        ref = dict(self.root, version=spec["version"])
        source, = spec["nodes"]
        rule = dict(op="regex", path="/result", value=r"工单\s+#\d{3}\b")
        spec["nodes"] = [source, dict(
            source, id="route", depends_on=[source["id"]],
            bindings={"text": spec["outputs"]["result"]},
            conditions={source["id"]: rule},
        )]
        self.action("author", "save", spec=spec)
        vid = self.publish(ref)["id"]
        self.approve()
        info = self.action("author", "share", id=vid,
                           user_ids=[self.user["reader"]["id"]], revoke=False)
        self.action("author", "delegate", id=vid, revoke=False,
                    paths=[row["path"] for row in info["paths"]])
        self.action("reader", "download", id=vid)
        self.assertEqual(self.action("reader", "get", **ref), spec)

        for offline, text, status in (
            (False, "待处理工单 #123", "success"),
            (True, "待处理工单 #1234", "skipped"),
        ):
            events = []
            self.action("reader", "run", offline=offline, confirmed=True,
                        inputs={"text": text}, _on_event=events.append, **ref)
            self.assertTrue(any(e["node_path"] == ["route"] and e["status"] == status
                                for e in events))

    def test_shared_assistant_preserves_rounds_and_downstream_bindings(self):
        spec = dict(self.items[-1], version="1.1.0")
        ref = dict(self.root, version=spec["version"])
        source = spec["nodes"][0]
        source["loop"] = {"group": "daily", "count": 2, "interval_seconds": 1}
        spec["nodes"].append({
            "id": "analyze", "uuid": source["uuid"], "version": source["version"],
            "depends_on": [source["id"]], "loop": source["loop"].copy(),
            "bindings": {"text": spec["outputs"]["result"].copy()},
        })
        spec["outputs"]["result"]["node"] = "analyze"
        self.action("author", "save", spec=spec)
        vid = self.publish(ref)["id"]
        self.approve()
        info = self.action("author", "share", id=vid,
                           user_ids=[self.user["reader"]["id"]], revoke=False)
        self.action("author", "delegate", id=vid, revoke=False,
                    paths=[row["path"] for row in info["paths"]])
        self.action("reader", "download", id=vid)
        # The first online run obtains the permit used by the offline run.
        for offline in (False, True):
            events = []
            result = self.action("reader", "run", offline=offline, confirmed=True,
                                 inputs={"text": "  test  message "}, _on_event=events.append, **ref)
            self.assertEqual(result, {"result": "TEST MESSAGE"})
            self.assertEqual(sum(e["status"] == "loop_wait" for e in events), 1)
            self.assertEqual(
                [(e["node_path"][0], e["iteration"]) for e in events
                 if len(e["node_path"]) == 1 and e["status"] == "success"],
                [("normalize", 1), ("analyze", 1), ("normalize", 2), ("analyze", 2)],
            )

    def test_client_replaces_signed_download_and_keeps_server_history(self):
        step = self.items[0]
        for version in ("1.0.0", "1.0.10"):
            ref = dict(uuid=step["uuid"], version=version)
            if version != "1.0.0":
                self.action("author", "save", spec=dict(step, version=version))
            vid = self.publish(ref)["id"]
            self.approve()
            self.action("author", "share", id=vid,
                        user_ids=[self.user["reader"]["id"]], revoke=False)
            rows = self.action("reader", "library")
            self.assertEqual([r["version"] for r in rows], [version])
            self.action("reader", "download", id=vid)
            self.assertEqual([r["version"] for r in self.action("reader", "list")], [version])
            for offline in (False, True):
                result = self.action("reader", "run", offline=offline, confirmed=True,
                                     inputs={"text": "  signed "}, **ref)
                self.assertEqual(result, {"result": "signed"})
        self.assertEqual(len(self.admin.call("resources")["items"]), 2)
        db = self.local["reader"].db
        with db.session() as session:
            self.assertEqual(len(db.resources(session).list()), 1)
            self.assertEqual(session.connection().exec_driver_sql("PRAGMA foreign_key_check").all(), [])
            self.assertEqual(session.query(db.tables["t_resource_transfer"]).count(), 2)
        self.assertEqual(len(list(db.root.iterdir())), 1)
        self.assertEqual(len(list((db.home / "proofs").iterdir())), 1)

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
