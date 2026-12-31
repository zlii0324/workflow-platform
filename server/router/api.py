import json
import os
import secrets
from functools import partial, wraps
from pathlib import Path
from urllib.parse import urlsplit

import psutil
from flask import Blueprint, Response, current_app, g, jsonify, request
from sqlalchemy import select

from server.repository.unit import Unit
from server.service import departments, exchange, prompts
from server.service.distribution import PackageError, permit, prepare, record_failure, redeem
from server.service.platform import (
    Platform,
    allow,
    authenticate,
    create_user,
    delete_user,
    edit_user,
    public,
    public_users,
    reset_password,
)
from shared.database import uid

api = Blueprint("api", __name__)


@api.errorhandler(PackageError)
def package_failure(exc):
    record_failure(current_app.db.home, exc)
    return jsonify(error=str(exc), code=exc.code, reference=exc.reference), exc.status


def data():
    val = request.get_json()
    if not isinstance(val, dict):
        raise ValueError("需要 JSON 对象")
    return val


def auth(func=None, *, refresh=False):
    if func is None:
        return partial(auth, refresh=refresh)

    @wraps(func)
    def wrapped(*args, **kwargs):
        app = current_app
        token = request.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return jsonify(error="请先登录"), 401
        # The endpoint, never a client-supplied header, selects the credential.
        signer = app.refresh_tokens if refresh else app.tokens
        lifetime = 30 * 86400 if refresh else 3600
        user_id, stamp, g.session_id = signer.loads(token[7:], max_age=lifetime)
        with app.db.session(write=request.method != "GET") as s:
            unit = Unit(app.db, s)
            # A valid signature alone is insufficient. Require an issued session
            # bound to this principal, without a matching revocation.
            log = unit.t["t_audit_log"]
            events = set(
                s.scalars(
                    select(log.action_code).where(
                        log.actor_id == user_id,
                        log.target_type == "session",
                        log.target_key == g.session_id,
                        log.outcome == "success",
                        log.action_code.in_(("login", "logout")),
                    )
                )
            )
            if "logout" in events:
                return jsonify(error="会话已注销，请重新登录"), 401
            if "login" not in events:
                return jsonify(error="会话不存在，请重新登录"), 401
            user = unit.one("user", id=user_id, deleted_at=None)
            allow(
                user and user.is_active and user.updated_at == stamp,
                "会话已失效，请重新登录",
            )
            platform = Platform(unit, user)
            if request.headers.get("X-Workflow-Admin") == "1":
                allow(platform.admin, "此账号没有管理员权限")
            return func(platform, *args, **kwargs)

    return wrapped


@api.get("/")
def index():
    nonce = secrets.token_urlsafe(24)
    html = Path(__file__).with_name("admin.html").read_text("utf-8")
    response = Response(html.replace("ADMIN_SCRIPT_NONCE", nonce), mimetype="text/html")
    response.headers["Content-Security-Policy"] = (
        f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; "
        "connect-src 'self'; img-src 'self'; form-action 'none'; "
        "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    )
    return response


@api.get("/api/health")
def health():
    return {"status": "ok", "version": "1.2", "tables": len(current_app.db.tables)}


def session_tokens(user, session_id, *, desktop):
    claims = [user.id, user.updated_at, session_id]
    result = {"token": current_app.tokens.dumps(claims)}
    if desktop:
        result["refresh_token"] = current_app.refresh_tokens.dumps(claims)
    return result


@api.post("/api/login")
def login():
    with current_app.db.session(write=True) as s:
        r = Unit(current_app.db, s)
        session_id = uid()
        u = authenticate(r, data(), session_id)
        profile = public(r, u)
        admin = request.headers.get("X-Workflow-Admin") == "1"
        if admin:
            allow(profile["admin"], "此账号没有管理员权限")
        desktop = not admin and request.headers.get("X-Workflow-Desktop") == "1"
        return dict(
            **session_tokens(u, session_id, desktop=desktop),
            user=profile,
            public_key=current_app.signing_key.public_key().public_bytes_raw().hex(),
        )


@api.post("/api/session/refresh")
@auth(refresh=True)
def refresh_session(p):
    return dict(
        **session_tokens(p.user, g.session_id, desktop=True),
        user=public(p.r, p.user),
    )


@api.get("/api/me")
@auth
def me(p):
    return {"user": public(p.r, p.user)}


@api.post("/api/logout")
@auth
def logout(p):
    p.r.audit(p.user, "logout", "session", g.session_id)
    return {"ok": True}


@api.get("/api/admin/environments")
@auth
def environments(p):
    """Only explicitly configured HTTPS origins or local development servers."""
    allow(p.admin)
    items = []
    try:
        entries = json.loads(os.getenv("WF_ADMIN_ENVIRONMENTS") or "{}")
        if not isinstance(entries, dict):
            raise ValueError
        for label, origin in entries.items():
            if not label.strip() or not isinstance(origin, str):
                raise ValueError
            url = urlsplit(origin)
            local = url.hostname in {"127.0.0.1", "localhost", "::1"}
            if (
                not url.hostname
                or not (url.scheme == "https" or (local and url.scheme == "http"))
                or url.username is not None
                or url.path not in {"", "/"}
                or url.query
                or url.fragment
                or "\\" in origin
                or url.port == 0
                or any(c.isspace() for c in origin)
            ):
                raise ValueError
            items.append(dict(label=label.strip(), origin=origin.rstrip("/")))
    except ValueError:
        return jsonify(error="请检查服务端 WF_ADMIN_ENVIRONMENTS 配置"), 500
    return dict(items=items)


@api.route("/api/departments", methods=["GET", "POST"])
@auth
def organization(p):
    allow(p.admin)
    if request.method == "POST":
        return departments.save(p, data()), 201
    return {"items": departments.list_departments(p.r)}


@api.route("/api/departments/<department_id>", methods=["POST", "DELETE"])
@auth
def edit_department(p, department_id):
    allow(p.admin)
    if request.method == "DELETE":
        departments.delete(p, department_id)
        return {"ok": True}
    return departments.save(p, data(), department_id)


@api.route("/api/users", methods=["GET", "POST"])
@auth
def users(p):
    allow(p.admin)
    if request.method != "POST":
        members = p.r.find("user", deleted_at=None)
        if "department_id" in request.args:
            ids = departments.department_ids(p.r, request.args["department_id"])
            members = [u for u in members if u.department_id in ids]
        return {"items": public_users(p.r, members)}
    u = create_user(p.r, data())
    p.r.audit(p.user, "create", "user", u.id)
    return public(p.r, u), 201


@api.route("/api/users/<user_id>", methods=["POST", "DELETE"])
@auth
def edit_account(p, user_id):
    if request.method == "DELETE":
        delete_user(p, user_id)
        return {"ok": True}
    return edit_user(p, user_id, data())


@api.post("/api/users/<user_id>/password")
@auth
def reset_account_password(p, user_id):
    reset_password(p, user_id, data())
    return {"ok": True}


@api.get("/api/prompts")
@auth
def generation_prompts(p):
    return {"items": prompts.current(p)}


@api.get("/api/prompts/<kind>/versions")
@auth
def generation_prompt_history(p, kind):
    return {"items": prompts.history(p, kind)}


@api.post("/api/prompts/<kind>")
@auth
def save_generation_prompt(p, kind):
    allow(p.admin)
    return prompts.save(p, kind, data())


@api.get("/api/metrics")
@auth
def metrics(p):
    allow(p.admin)
    return dict(
        cpu_percent=psutil.cpu_percent(interval=0.1),
        memory_percent=psutil.virtual_memory().percent,
        disk_percent=psutil.disk_usage(current_app.db.home).percent,
    )


@api.route("/api/resources", methods=["GET", "POST"])
@auth
def resources(p):
    if request.method == "GET":
        return dict(items=p.rows())
    body = data()
    if "manifest" in body:
        return exchange.publish(p, body["manifest"], body["items"]), 201
    return {"ids": p.upload(body["items"])}, 201


@api.post("/api/resources/preflight")
@auth
def preflight(p):
    body = data()
    if set(body) != {"items"}:
        raise ValueError("请仅提交预检清单")
    return {"items": exchange.preflight(p, body["items"])}


@api.get("/api/library")
@auth
def library(p):
    return {"items": exchange.library(p)}


@api.get("/api/resources/<vid>/access")
@auth
def access(p, vid):
    return exchange.access(p, vid)


@api.get("/api/resources/<vid>")
@auth
def get_version(p, vid):
    v = p.r.get("resource_version", vid)
    allow(p.admin or p.owner(v), "请通过审核后的分发包下载")
    result = {"spec": p.spec(v)}
    if p.admin and request.headers.get("X-Workflow-Admin") == "1":
        # The review is per version, while a share applies across versions.
        review = p.r.latest(vid)
        policy = p.r.one("execution_policy", version_id=vid)
        result.update(
            status=v.status,
            review=review.status if review else "unreviewed",
            high_risk=bool(policy and policy.risk_level == "high"),
            shared_user_ids=[
                grant.user_id for grant in p.r.find(
                    "resource_permission", resource_id=v.resource_id, permission_id="execute"
                )
            ],
        )
    return result


@api.post("/api/resources/<vid>/<op>")
@auth
def manage(p, vid, op):
    app = current_app
    if op == "prepare":
        # Existing clients expect a JSON ticket. Only opt-in clients accept a ZIP.
        options = request.get_json(silent=True)
        direct = isinstance(options, dict) and options.get("direct") is True
        result = prepare(
            p,
            vid,
            app.signing_key,
            app.db.home,
            app.config["TICKET_TTL"],
            app.config["PACKAGE_TTL"],
            direct=direct,
        )
        if isinstance(result, bytes):
            return Response(result, mimetype="application/zip")
        return result
    if op == "permit":
        return permit(p, vid, app.signing_key)
    body = data()
    if op == "recipients":
        return exchange.recipients(p, vid, body["query"])
    if (op == "share" and "user_ids" in body) or (op == "delegate" and "paths" in body):
        return exchange.change_access(p, vid, op, body)
    p.manage(vid, op, body)
    return {"ok": True}


@api.post("/api/download")
@auth
def download(p):
    return Response(
        redeem(p, data()["ticket"], current_app.db.home), mimetype="application/zip"
    )
