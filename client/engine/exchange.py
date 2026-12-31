"""Desktop transfer boundary. Credentials are supplied by main for one IPC call."""

from uuid import UUID

from client.engine.latest import latest_rows
from client.engine.sync import Remote
from shared.database import now, uid
from shared.protocol import digest, ensure, key


def summary(spec):
    return dict(
        uuid=spec["uuid"], version=spec["version"], kind=spec["kind"], hash=digest(spec)
    )


def check(conn, app, uuid, version):
    specs = app.action(dict(action="export", uuid=uuid, version=version))
    manifest = [summary(spec) for spec in specs]
    statuses = conn.call("resources/preflight", {"items": manifest})["items"]
    ensure(len(statuses) == len(specs), "预检清单不完整")
    items = []
    for spec, item, status in zip(specs, manifest, statuses):
        ensure(key(status) == key(item), "预检版本不匹配")
        items.append(
            dict(
                item,
                status=status["status"],
                root=key(item) == (uuid, version),
                name=spec["name"],
                spec=spec,
            )
        )
    return items


def _track(app, conn, items, batch, status):
    """Persist only identity, digest and result, never the definition or session."""
    db = app.db
    with db.session(True) as s:
        profile = conn.profile(db, s)
        repo = db.resources(s)
        transfer = db.tables["t_resource_transfer"]
        for row in items:
            if status in ("running", "conflict"):
                s.add(
                    transfer(
                        id=uid(),
                        profile_id=profile,
                        batch_uuid=batch,
                        resource_uuid=row["uuid"],
                        version_no=row["version"],
                        local_version_id=repo.version_id(*key(row)),
                        direction="upload",
                        status=status,
                        started_at=now(),
                        finished_at=None if status == "running" else now(),
                    )
                )
            else:
                entry = (
                    s.query(transfer)
                    .filter_by(
                        profile_id=profile,
                        batch_uuid=batch,
                        resource_uuid=row["uuid"],
                        version_no=row["version"],
                    )
                    .one()
                )
                entry.status = status
                entry.finished_at = now()
                if status == "success":
                    entry.remote_hash = row["hash"]


def upload(conn, app, uuid, version, selected):
    # Reload the immutable local closure and verify the versions explicitly approved
    # in the UI; a concurrent identical upload may have reduced the missing set.
    rows = check(conn, app, uuid, version)
    missing = [row for row in rows if row["status"] == "missing"]
    conflicts = [row for row in rows if row["status"] == "conflict"]
    batch = uid()
    if conflicts:
        _track(app, conn, conflicts, batch, "conflict")
        raise ValueError("版本内容冲突，请先生成新版本")
    ensure(
        all(row["status"] in ("reuse", "missing") for row in rows), "含无权分发的版本"
    )
    ensure(isinstance(selected, list), "未确认要提交的版本")
    approved = {(*key(row), row["hash"]) for row in selected}
    ensure(
        len(approved) == len(selected)
        and {(*key(row), row["hash"]) for row in missing}
        <= approved
        <= {(*key(row), row["hash"]) for row in rows},
        "请确认全部缺失依赖及所选版本的摘要",
    )
    _track(app, conn, rows, batch, "running")
    try:
        result = conn.call(
            "resources",
            dict(
                manifest=[summary(row["spec"]) for row in rows],
                items=[row["spec"] for row in missing],
            ),
        )
    except Exception:
        _track(app, conn, rows, batch, "failed")
        raise
    _track(app, conn, rows, batch, "success")
    return result


def library(conn, app):
    rows = conn.call("library")["items"]
    by_key = {key(row): row for row in rows}
    for row in rows:
        row["downloaded"] = False
    db = app.db
    with db.session(True) as s:
        profile = conn.profile(db, s)
        state = db.tables["t_remote_state"]
        for local in db.resources(s).list():
            previous = s.get(state, (profile, local["id"]))
            if not previous or not previous.can_execute:
                continue
            remote = by_key.get(key(local))
            previous.checked_at = now()
            if (
                remote
                and remote["status"] == "ready"
                and remote["review"] == "approved"
                and remote["content_hash"] == local["content_hash"]
            ):
                remote["downloaded"] = True
                continue
            # Denials seen on the server must also invalidate an earlier offline permit.
            previous.can_execute = 0
            permit = s.get(db.tables["t_execution_permit"], (profile, local["id"]))
            if permit and not permit.revoked_at:
                permit.revoked_at = now()
    return latest_rows(rows)


def run_imported(conn, app, req, confirm, offline):
    entry = dict(uuid=req["uuid"], version=req["version"])
    if not offline:
        found = next(
            (row for row in conn.call("resources")["items"] if key(row) == key(entry)),
            None,
        )
        if not found or found["status"] != "ready" or found["review"] != "approved":
            conn.invalidate(app, entry)
            raise ValueError("版本未审核、已停用或共享已撤销")
        entry = found
    return conn.run(
        app,
        entry,
        req.get("inputs", {}),
        confirmed=req.get("confirmed") is True,
        offline=offline,
        confirm=confirm,
        on_event=req.get("_on_event"),
        control=req.get("_control"),
        debug=req.get("debug"),
    )


def dispatch(app, req, confirm=None):
    cfg = req.get("connection")
    ensure(isinstance(cfg, dict), "请先登录服务器")
    offline = cfg.get("offline") is True
    action = req["action"]
    ensure(not offline or action == "run", "此操作需要连接服务器")
    conn = Remote(cfg["url"], cfg["public_key"], cfg.get("token", ""), cfg["account"])
    ensure(offline or conn.token, "缺少登录会话")
    if action == "run":
        return run_imported(conn, app, req, confirm, offline)
    if action == "preflight":
        return dict(items=check(conn, app, *key(req)))
    if action == "upload":
        result = upload(conn, app, *key(req), req["selected"])
        return {k: result[k] for k in ("id", "uploaded", "reused")}
    if action == "library":
        return library(conn, app)
    vid = str(UUID(req["id"]))
    path = "resources/" + vid + "/"
    if action == "download":
        # Use the selected identity to check the signed manifest. Authorization
        # still happens on the server, including all dependencies, at prepare time.
        if req.get("uuid") and req.get("version"):
            entry = dict(id=vid, uuid=req["uuid"], version=req["version"])
        else:  # Older IPC callers passed only the version ID.
            entry = next(
                (row for row in conn.call("resources")["items"] if row["id"] == vid), None
            )
            ensure(entry, "此版本不可见或已撤销授权")
        return dict(count=len(conn.download(app, entry)))
    if action == "access":
        return conn.call(path + "access")
    if action == "recipients":
        result = conn.call(path + "recipients", {"query": req["query"]})
        return result if isinstance(req["query"], dict) else result["items"]
    ensure(action in ("share", "delegate"), "无效操作")
    field = "user_ids" if action == "share" else "paths"
    return conn.call(path + action, {field: req[field], "revoke": req["revoke"]})
