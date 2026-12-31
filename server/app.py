import os
import secrets
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify, request
from itsdangerous import BadData, URLSafeTimedSerializer
from sqlalchemy.exc import DBAPIError, DataError, IntegrityError

from server.database.oceanbase import db_error_code, open_database
from server.repository.unit import Unit
from server.router.api import api, package_failure
from server.service.distribution import PackageError, signing_key
from server.service.platform import bootstrap
from shared.database import now


def create_app(home=None, password=None, *, standalone=False):
    load_dotenv(Path(__file__).with_name(".env"))
    env = os.getenv("WF_ENV", "dev")
    if env not in {"dev", "test", "prod"}:
        raise RuntimeError("WF_ENV 可选 dev、test、prod")
    if env != "dev" or os.getenv("WF_HOST", "127.0.0.1") not in {
        "127.0.0.1",
        "localhost",
        "::1",
    }:
        if (password or os.getenv("WF_ADMIN_PASSWORD")) == "Admin123":
            raise RuntimeError("开发默认口令仅限开发环境回环地址")
    app = Flask(__name__, static_folder=None)
    app.db = open_database(
        home or os.getenv("WF_SERVER_HOME", "var/server"), standalone=standalone
    )
    app.config.update(
        MAX_CONTENT_LENGTH=100 * 1024 * 1024,
        TICKET_TTL=int(os.getenv("WF_TICKET_TTL", "300")),
        PACKAGE_TTL=int(os.getenv("WF_PACKAGE_TTL", "1800")),
    )
    secret = os.getenv("WF_SECRET") or secrets.token_hex(32)
    app.tokens = URLSafeTimedSerializer(secret, salt="workflow-login-v2")
    app.refresh_tokens = URLSafeTimedSerializer(secret, salt="workflow-desktop-refresh-v1")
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
                if d.package_key:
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
            detail = str(exc.orig)
            duplicate = db_error_code(exc) == 1062
            if "UNIQUE constraint failed: t_user.login_name" in detail or (
                duplicate and "login_name" in detail
            ):
                return jsonify(error="登录账号已存在"), 409
            if "UNIQUE constraint failed: t_user.employee_no" in detail or (
                duplicate and "employee_no" in detail
            ):
                return jsonify(error="工号已存在"), 409
            return jsonify(error="重复提交或违反数据约束"), 409
        if isinstance(exc, DataError):
            return (
                jsonify(error="字段超出允许范围，请检查名称、节点标识或路径长度"),
                400,
            )
        packaging = request.endpoint == "api.download" or (
            request.endpoint == "api.manage" and request.view_args.get("op") == "prepare"
        )
        if isinstance(exc, DBAPIError):
            app.logger.error(
                "database request failed backend=%s code=%s",
                app.db.backend,
                db_error_code(exc),
            )
            if packaging:
                return package_failure(PackageError(
                    "PACKAGE_DB", "分发存储暂时不可用，请稍后重试", "-", exc
                ))
            return jsonify(error="数据库访问失败，请刷新并核对操作结果"), 503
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
        if packaging:
            return package_failure(PackageError(
                "PACKAGE_INTERNAL", "下载失败，请将错误编号提供给管理员", "-", exc, 500
            ))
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
    print("当前数据库", app.db.backend, flush=True)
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
