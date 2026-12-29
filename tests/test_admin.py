"""Management API tests. Run with --browser for the optional local Chrome suite."""

import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from werkzeug.serving import make_server

from client.demos.title import examples
from server.app import create_app

ENV = {
    "WF_ADMIN": "admin",
    "WF_ENV": "dev",
    "WF_DB_BACKEND": "sqlite",
    "WF_ADMIN_ENVIRONMENTS": '{"单机版":"http://127.0.0.1:18765/"}',
    "PYTHON_DOTENV_DISABLED": "1",
}
ADMIN = {"X-Workflow-Admin": "1"}


class AdminSessionTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, **ENV, WF_SECRET=secrets.token_hex(32))
        env.start()
        self.addCleanup(env.stop)
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.password = secrets.token_urlsafe(24)
        self.start()
        self.headers = {**ADMIN, "Authorization": "Bearer " + self.login()}

    def start(self):
        self.app = create_app(self.home.name, self.password)
        self.addCleanup(self.app.db.engine.dispose)
        self.client = self.app.test_client()

    def login(self):
        response = self.client.post(
            "/api/login",
            headers=ADMIN,
            json=dict(login="admin", password=self.password),
        )
        self.assertEqual(response.status_code, 200)
        return response.json["token"]

    def test_restored_and_revoked_after_restart(self):
        other = {**ADMIN, "Authorization": "Bearer " + self.login()}
        self.app.db.engine.dispose()
        self.start()
        self.assertEqual(self.client.get("/api/me", headers=self.headers).status_code, 200)
        response = self.client.post("/api/logout", headers=self.headers, json={})
        self.assertEqual(response.status_code, 200)
        self.app.db.engine.dispose()
        self.start()
        self.assertEqual(self.client.get("/api/me", headers=self.headers).status_code, 401)
        self.assertEqual(self.client.get("/api/me", headers=other).status_code, 200)

    def test_missing_server_session(self):
        # Keep the signed token intact but remove its issuance record.
        with self.app.db.session(write=True) as session:
            audit = self.app.db.tables["t_audit_log"]
            session.query(audit).filter_by(action_code="login").delete()
        response = self.client.get("/api/me", headers=self.headers)
        self.assertEqual(response.status_code, 401)

    def test_admin_and_desktop_login_are_distinct(self):
        credentials = dict(login="member", password=self.password)
        created = self.client.post(
            "/api/users",
            headers=self.headers,
            json=dict(**credentials, display_name="普通用户"),
        )
        self.assertEqual(created.status_code, 201)
        denied = self.client.post("/api/login", headers=ADMIN, json=credentials)
        self.assertEqual(denied.status_code, 403)
        desktop = self.client.post("/api/login", json=credentials)
        self.assertEqual(desktop.status_code, 200)
        headers = {"Authorization": "Bearer " + desktop.json["token"]}
        self.assertEqual(self.client.get("/api/me", headers=headers).status_code, 200)
        denied = self.client.get("/api/me", headers={**headers, **ADMIN})
        self.assertEqual(denied.status_code, 403)
        denied = self.client.get("/api/admin/environments", headers=headers)
        self.assertEqual(denied.status_code, 403)

    def test_server_managed_origins(self):
        path = "/api/admin/environments"
        result = self.client.get(path, headers=self.headers)
        self.assertEqual(result.json["items"][0]["origin"], "http://127.0.0.1:18765")
        for origin in ("http://example.org", "https://example.org/?x=1", "https://a@b"):
            with self.subTest(origin=origin), patch.dict(
                os.environ, WF_ADMIN_ENVIRONMENTS=json.dumps({"invalid": origin})
            ):
                response = self.client.get(path, headers=self.headers)
                self.assertEqual(response.status_code, 500)
                self.assertNotIn(origin, response.json["error"])


def run_browser():
    """An ephemeral loopback service. No production settings or persistent keys."""
    with tempfile.TemporaryDirectory() as home, patch.dict(
        os.environ, **ENV, WF_SECRET=secrets.token_hex(32)
    ):
        pwd = secrets.token_urlsafe(24)
        app = create_app(home, pwd)
        client = app.test_client()
        creds = dict(login="admin", password=pwd)
        login = client.post("/api/login", json=creds).json
        headers = {"Authorization": "Bearer " + login["token"]}

        def create(path, **fields):
            result = client.post("/api/" + path, json=fields, headers=headers)
            if result.status_code != 201:
                raise RuntimeError(result.status_code)

        create("resources", items=examples())
        for i in range(1, 10):
            create("resources", items=[dict(x, version=f"1.0.{i}") for x in examples()[:2]])
        for i in range(2):
            create("users", login=f"member-{i}", display_name=f"成员 {i}", password=pwd)
        with make_server("127.0.0.1", 0, app, threaded=True) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                script = Path(__file__).with_name("admin_browser.mjs")
                subprocess.run(
                    ["node", str(script)],
                    input=json.dumps([server.server_port, pwd]),
                    text=True,
                    timeout=100,
                    check=True,
                )
            finally:
                server.shutdown()
                thread.join()
                app.db.engine.dispose()


if __name__ == "__main__":
    if sys.argv[1:] == ["--browser"]:
        run_browser()
    else:
        unittest.main()
