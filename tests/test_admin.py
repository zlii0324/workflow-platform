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
DESKTOP = {"X-Workflow-Desktop": "1"}


def bearer(token):
    return {"Authorization": "Bearer " + token}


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

    def desktop_login(self, login="admin", password=None):
        response = self.client.post(
            "/api/login", headers=DESKTOP,
            json=dict(login=login, password=password or self.password),
        )
        self.assertEqual(response.status_code, 200)
        return response.json

    def refresh(self, token, status=200):
        response = self.client.post("/api/session/refresh", headers=bearer(token))
        self.assertEqual(response.status_code, status)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response.json

    def test_desktop_refresh_requires_opt_in_and_separate_credentials(self):
        for headers in ({}, ADMIN, {**ADMIN, **DESKTOP}, {"X-Workflow-Desktop": "0"}):
            with self.subTest(headers=headers):
                response = self.client.post(
                    "/api/login", headers=headers,
                    json=dict(login="admin", password=self.password),
                )
                self.assertEqual(response.status_code, 200)
                self.assertNotIn("refresh_token", response.json)
        session = self.desktop_login()
        refresh = session["refresh_token"]
        self.refresh(session["token"], 401)
        self.assertEqual(self.client.post("/api/session/refresh").status_code, 401)
        self.assertEqual(self.client.get("/api/me", headers=bearer(refresh)).status_code, 401)
        self.assertEqual(self.client.post("/api/logout", headers=bearer(refresh)).status_code, 401)
        self.assertEqual(self.refresh(refresh)["user"], session["user"])

    def test_refresh_slides_30_days_without_reissuing_login(self):
        start = 1_800_000_000
        with patch("itsdangerous.timed.TimestampSigner.get_timestamp", return_value=start) as clock:
            original = self.desktop_login()
            claims = self.app.tokens.loads(original["token"])
            clock.return_value = start + 3601
            self.assertEqual(self.client.get("/api/me", headers=bearer(original["token"])).status_code, 401)
            clock.return_value = start + 29 * 86400
            renewed = self.refresh(original["refresh_token"])
            self.assertEqual(set(renewed), {"token", "refresh_token", "user"})
            self.assertEqual(self.app.tokens.loads(renewed["token"]), claims)
            self.assertEqual(self.app.refresh_tokens.loads(renewed["refresh_token"]), claims)
            self.assertEqual(self.client.get("/api/me", headers=bearer(renewed["token"])).status_code, 200)
            clock.return_value = start + 30 * 86400 + 1
            self.refresh(original["refresh_token"], 401)
            self.refresh(renewed["refresh_token"])
        with self.app.db.session() as s:
            log = self.app.db.tables["t_audit_log"]
            self.assertEqual(s.query(log).filter_by(
                actor_id=claims[0], target_key=claims[2], action_code="login",
            ).count(), 1)

    def test_refresh_reuses_issued_session_and_logout_revokes_all_its_tokens(self):
        first = self.desktop_login()
        other = self.desktop_login()
        self.app.db.engine.dispose()
        self.start()
        renewed = self.refresh(first["refresh_token"])
        response = self.client.post("/api/logout", headers=bearer(renewed["token"]))
        self.assertEqual(response.status_code, 200)
        for session in (first, renewed):
            self.refresh(session["refresh_token"], 401)
            self.assertEqual(self.client.get("/api/me", headers=bearer(session["token"])).status_code, 401)
        self.refresh(other["refresh_token"])
        with self.app.db.session(write=True) as s:
            s.query(self.app.db.tables["t_audit_log"]).filter_by(action_code="login").delete()
        self.refresh(other["refresh_token"], 401)

    def test_account_invalidation_applies_to_desktop_refresh(self):
        created = self.client.post(
            "/api/users", headers=self.headers,
            json=dict(login="member", password=self.password, display_name="普通用户"),
        )
        self.assertEqual(created.status_code, 201)
        path = "/api/users/" + created.json["id"]
        token = self.desktop_login("member")["refresh_token"]
        self.refresh(token)
        for active in (False, True):
            self.assertEqual(self.client.post(
                path, headers=self.headers, json=dict(is_active=active),
            ).status_code, 200)
            self.refresh(token, 403)
        token = self.desktop_login("member")["refresh_token"]
        password = secrets.token_urlsafe(24)
        self.assertEqual(self.client.post(
            path + "/password", headers=self.headers, json=dict(password=password),
        ).status_code, 200)
        self.refresh(token, 403)
        token = self.desktop_login("member", password)["refresh_token"]
        self.assertEqual(self.client.delete(path, headers=self.headers).status_code, 200)
        self.refresh(token, 403)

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

        create("resources", items=[dict(x, category="月度报表") for x in examples()])
        for i in range(1, 10):
            categories = {
                1: ("资料  QA", "资料  QA"),
                2: ("资料  qa", "GENERAL"),
            }.get(i, ("general", "通用"))
            create("resources", items=[
                dict(x, version=f"1.0.{i}", category=category)
                for x, category in zip(examples()[:2], categories)
            ])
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
