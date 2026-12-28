import os
import tempfile
import unittest
from unittest.mock import patch

from server.app import create_app


class PromptTests(unittest.TestCase):
    def test_publish_reset_rollback_and_view_permissions(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
            os.environ, WF_ADMIN="admin", WF_ENV="dev", PYTHON_DOTENV_DISABLED="1"
        ):
            pwd = "prompt.test.1234"
            app = create_app(tmp, pwd)
            self.addCleanup(app.db.engine.dispose)
            c = app.test_client()

            def credentials(login):
                result = c.post("/api/login", json=dict(login=login, password=pwd))
                return {"Authorization": "Bearer " + result.json["token"]}

            admin = credentials("admin")
            c.post(
                "/api/users",
                json=dict(login="user", display_name="Member", password=pwd),
                headers=admin,
            )
            member = credentials("user")
            path = "/api/prompts"
            self.assertEqual(c.get(path).status_code, 401)
            current = lambda: c.get(path, headers=member).json["items"]
            self.assertEqual(current(), [])
            self.assertEqual(
                c.post(
                    path + "/other", json=dict(content="test"), headers=admin
                ).status_code,
                400,
            )
            for kind in ("step", "workflow", "assistant"):
                action = path + "/" + kind
                history = action + "/versions"
                body = {"content": "请限定输出字段"}
                self.assertEqual(
                    c.post(action, json=body, headers=member).status_code, 403
                )
                self.assertEqual(c.get(history, headers=member).status_code, 403)
                self.assertEqual(
                    c.post(
                        action, json={"content": "x" * 2001}, headers=admin
                    ).status_code,
                    400,
                )
                first = c.post(action, json=body, headers=admin).json
                self.assertEqual(first, dict(**body, kind=kind, version=1))
                self.assertIn(first, current())
                c.post(action, json={"content": ""}, headers=admin)
                self.assertFalse(any(row["kind"] == kind for row in current()))
                c.post(action, json=body, headers=admin)
                versions = c.get(history, headers=admin).json["items"]
                self.assertEqual([v["version"] for v in versions], [3, 2, 1])
                self.assertEqual(versions[1]["content"], "")
                self.assertTrue(all(v["created_at"] for v in versions))
            self.assertEqual(len(current()), 3)
            app.db.engine.dispose()
