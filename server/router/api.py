from functools import wraps
from pathlib import Path

import psutil
from flask import Blueprint, Response, current_app, jsonify, request

from server.repository.unit import Unit
from server.service.distribution import permit, prepare, redeem
from server.service.platform import Platform, allow, authenticate, create_user, public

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
        user_id, stamp = app.tokens.loads(token[7:], max_age=3600)
        with app.db.session(write=request.method != "GET") as s:
            unit = Unit(app.db, s)
            user = unit.get("user", user_id)
            allow(user.is_active and user.updated_at == stamp, "会话已失效，请重新登录")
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
            token=current_app.tokens.dumps([u.id, u.updated_at]), user=public(r, u)
        )


@api.route("/api/users", methods=["GET", "POST"])
@auth
def users(p):
    allow(p.admin)
    if request.method == "GET":
        return {"items": [public(p.r, u) for u in p.r.find("user")]}
    u = create_user(p.r, data())
    p.r.audit(p.user, "create", "user", u.id)
    return public(p.r, u), 201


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
    return {"ids": p.upload(data()["items"])}, 201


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
    p.manage(vid, op, data())
    return {"ok": True}


@api.post("/api/download")
@auth
def download(p):
    return Response(
        redeem(p, data()["ticket"], current_app.db.home), mimetype="application/zip"
    )


@api.post("/api/users/<user_id>")
@auth
def edit_account(p, user_id):
    from server.service.platform import edit_user

    return edit_user(p, user_id, data())
