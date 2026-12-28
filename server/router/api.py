from functools import wraps
from pathlib import Path

import psutil
from flask import Blueprint, Response, current_app, g, jsonify, request

from server.database.models import uid
from server.repository.unit import Unit
from server.service.distribution import permit, prepare, redeem
from server.service import departments, exchange, prompts
from server.service.platform import (
    Platform,
    allow,
    authenticate,
    create_user,
    delete_user,
    edit_user,
    public,
    reset_password,
)

api = Blueprint("api", __name__)


def data():
    val = request.get_json()
    if not isinstance(val, dict):
        raise ValueError("需要 JSON 对象")
    return val


def auth(func):
    @wraps(func)
    def wrapped(*args, **kwargs):
        app = current_app
        token = request.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return jsonify(error="请先登录"), 401
        user_id, stamp, g.session_id = app.tokens.loads(token[7:], max_age=3600)
        with app.db.session(write=request.method != "GET") as s:
            unit = Unit(app.db, s)
            # Session IDs are random per login. Revocation survives a restart with WF_SECRET.
            if unit.one(
                "audit_log",
                action_code="logout",
                target_type="session",
                target_key=g.session_id,
            ):
                return jsonify(error="会话已注销，请重新登录"), 401
            user = unit.one("user", id=user_id, deleted_at=None)
            allow(
                user and user.is_active and user.updated_at == stamp,
                "会话已失效，请重新登录",
            )
            return func(Platform(unit, user), *args, **kwargs)

    return wrapped


@api.get("/")
def index():
    return Response(
        Path(__file__).with_name("admin.html").read_text("utf-8"), mimetype="text/html"
    )


@api.get("/api/health")
def health():
    return {"status": "ok", "version": "1.2", "tables": len(current_app.db.tables)}


@api.post("/api/login")
def login():
    with current_app.db.session(write=True) as s:
        r = Unit(current_app.db, s)
        u = authenticate(r, data())
        return dict(
            token=current_app.tokens.dumps([u.id, u.updated_at, uid()]),
            user=public(r, u),
            public_key=current_app.signing_key.public_key().public_bytes_raw().hex(),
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
        return {"items": [public(p.r, u) for u in members]}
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
    return {"spec": p.spec(v)}


@api.post("/api/resources/<vid>/<op>")
@auth
def manage(p, vid, op):
    app = current_app
    if op == "prepare":
        return prepare(
            p,
            vid,
            app.signing_key,
            app.db.home,
            app.config["TICKET_TTL"],
            app.config["PACKAGE_TTL"],
        )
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
