import os
import secrets
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify
from itsdangerous import BadData, URLSafeTimedSerializer
from sqlalchemy.exc import IntegrityError

from server.database.models import ServerDatabase
from server.repository.unit import Unit
from server.router.api import api
from server.service.distribution import signing_key
from server.service.platform import bootstrap
from shared.database import now


def create_app(home=None, password=None):
    load_dotenv(Path(__file__).with_name(".env"))
    if os.getenv("WF_ENV", "dev") != "dev":
        raise RuntimeError("仅提供 SQLite 开发实现，禁止测试/生产环境静默回退")
    if os.getenv("WF_HOST", "127.0.0.1") not in {"127.0.0.1", "localhost", "::1"}:
        if (password or os.getenv("WF_ADMIN_PASSWORD")) == "Admin123":
            raise RuntimeError("开发默认口令仅限回环地址")
    app = Flask(__name__, static_folder=None)
    app.db = ServerDatabase(home or os.getenv("WF_SERVER_HOME", "var/server"))
    app.config.update(
        MAX_CONTENT_LENGTH=100 * 1024 * 1024,
        TICKET_TTL=int(os.getenv("WF_TICKET_TTL", "300")),
        PACKAGE_TTL=int(os.getenv("WF_PACKAGE_TTL", "1800")),
    )
    app.tokens = URLSafeTimedSerializer(
        os.getenv("WF_SECRET") or secrets.token_hex(32), salt="workflow-login-v2"
    )
    with app.db.session(True) as s:
        app.signing_key = signing_key(app.db.home)
        r = Unit(app.db, s)
        bootstrap(
            r,
            os.getenv("WF_ADMIN", "admin"),
            password or os.getenv("WF_ADMIN_PASSWORD"),
        )
        for d in r.find("distribution", status="ready"):
            if d.expires_at <= now():
                (app.db.home / "packages" / (d.id + ".zip")).unlink(missing_ok=True)
                d.status = "expired"
    app.register_blueprint(api)

    @app.errorhandler(Exception)
    def error(exc):
        from werkzeug.exceptions import HTTPException

        if isinstance(exc, HTTPException):
            return jsonify(error=exc.name), exc.code
        if isinstance(exc, BadData):
            return jsonify(error="会话已过期"), 401
        if isinstance(exc, PermissionError):
            return jsonify(error=str(exc)), 403
        if isinstance(exc, IntegrityError):
            if "UNIQUE constraint failed: t_user.login_name" in str(exc.orig):
                return jsonify(error="登录账号已存在"), 409
            if "UNIQUE constraint failed: t_user.employee_no" in str(exc.orig):
                return jsonify(error="工号已存在"), 409
            return jsonify(error="重复提交或违反数据约束"), 409
        if isinstance(
            exc,
            (
                KeyError,
                ValueError,
                TypeError,
                AttributeError,
                IndexError,
                RecursionError,
            ),
        ):
            return jsonify(error=str(exc)[:240]), 400
        app.logger.exception("request failed")
        return jsonify(error="内部错误"), 500

    @app.after_request
    def headers(resp):
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["X-Frame-Options"] = "DENY"
        return resp

    return app


if __name__ == "__main__":
    from waitress import serve

    app = create_app()
    print(
        "服务端公钥（请独立分发给客户端）",
        app.signing_key.public_key().public_bytes_raw().hex(),
        flush=True,
    )
    serve(
        app,
        host=os.getenv("WF_HOST", "127.0.0.1"),
        port=int(os.getenv("WF_PORT", "8001")),
        threads=int(os.getenv("WF_THREADS", "4")),
    )
