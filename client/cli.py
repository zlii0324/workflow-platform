"""Local application API. The desktop main process is the only IPC consumer."""

import argparse
import json
import os
import sys
from pathlib import Path
from uuid import UUID

from client.runner import Runner
from server.database.models import Database, now, uid
from server.repository.resources import Resources
from shared.demo import examples
from shared.files import publish
from shared.protocol import digest, ensure, key, validate, walk


class Local:
    def __init__(self, home):
        self.db = Database(home, "client")
        # Portable, private workspace identity, independent from server accounts.
        identity = self.db.home / "owner.uuid"
        if not identity.exists():
            with self.db.session(write=True) as session:
                if not identity.exists():
                    r = self.db.tables["t_resource"]
                    v = self.db.tables["t_resource_version"]
                    o = self.db.tables["t_local_origin"]
                    existing = (
                        session.query(r.owner_uuid)
                        .join(v, r.id == v.resource_id)
                        .join(o, v.id == o.version_id)
                        .filter(o.origin_kind.in_(["local", "generated"]))
                        .first()
                    )
                    publish(identity, (existing[0] if existing else uid()).encode())
        self.owner = str(UUID(identity.read_text("utf-8")))

    def action(self, req, confirm=None):
        act = req["action"]
        if act in ("draftGet", "draftPut", "draftDelete"):
            from client.drafts import draft

            return draft(self, req)
        if act in (
            "preflight",
            "upload",
            "library",
            "download",
            "access",
            "recipients",
            "share",
            "delegate",
        ):
            from client.exchange import dispatch

            return dispatch(self, req)
        if act == "run" and req.get("connection"):
            with self.db.session() as s:
                vid = Resources(s, self.db.root, False).version_id(*key(req))
                origin = s.get(self.db.tables["t_local_origin"], vid)
                imported = origin and origin.origin_kind == "imported"
            if imported:
                from client.exchange import dispatch

                return dispatch(self, req, confirm)
        with self.db.session(
            write=act not in ("get", "list", "export", "inspect")
        ) as s:
            repo = Resources(s, self.db.root, False)
            Origin = self.db.tables["t_local_origin"]

            def resolve(u, v):
                spec = repo.load(u, v)
                vid = repo.version_id(u, v)
                state = s.get(self.db.tables["t_resource_version"], vid)
                ensure(state.status == "ready", "版本不可用")
                origin = s.get(Origin, vid)
                ensure(
                    origin and origin.origin_kind in ("local", "generated"),
                    "本地运行需可信来源，导入版本须单独验证执行许可",
                )
                return spec

            def visible(vid):
                origin = s.get(Origin, vid)
                if not origin:
                    return False
                if origin.origin_kind in ("local", "generated"):
                    return True
                State = self.db.tables["t_remote_state"]
                return (
                    s.query(State)
                    .filter_by(version_id=vid, can_execute=1, remote_status="ready")
                    .first()
                    is not None
                )

            def catalog():
                return [
                    dict(r, origin=s.get(Origin, r["id"]).origin_kind)
                    for r in repo.list()
                    if visible(r["id"])
                ]

            if act == "list":
                return catalog()
            if act in ("save", "seed"):
                for spec in examples() if act == "seed" else [req["spec"]]:
                    validate(spec, resolve)
                    vid = repo.save(spec, self.owner)
                    if not s.get(Origin, vid):
                        s.add(
                            Origin(
                                version_id=vid,
                                origin_kind=(
                                    "generated" if req.get("generated") else "local"
                                ),
                                recorded_at=now(),
                            )
                        )
                        s.flush()
                rows = catalog()
                return (
                    rows
                    if act == "seed"
                    else next(row for row in rows if row["id"] == vid)
                )
            if act in ("get", "inspect"):
                ensure(
                    visible(repo.version_id(req["uuid"], req["version"])),
                    "依赖仅能随授权的上层版本使用",
                )
                spec = repo.load(*key(req))
                if act == "get":
                    return spec
                items = {}
                for _, obj in walk(spec, repo.load):
                    origin = s.get(Origin, repo.version_id(*key(obj)))
                    permissions = obj.get("permissions", obj.get("capabilities", []))
                    if isinstance(permissions, dict):
                        permissions = [k for k, v in permissions.items() if v is True]
                    items[key(obj)] = dict(
                        uuid=obj["uuid"],
                        version=obj["version"],
                        name=obj["name"],
                        kind=obj["kind"],
                        root=key(obj) == key(req),
                        publisher=origin.publisher_uuid or self.owner,
                        capabilities=permissions,
                        dependencies=obj.get("dependencies", []),
                    )
                return {"items": list(items.values())}
            ensure(act in ("run", "export"), "无效操作")
            root = repo.load(req["uuid"], req["version"])
            if act == "run" and req.get("remote"):
                from client.sync import authorize

                resolve = authorize(self, s, repo, root, req["remote"])
            frozen = {}
            for _, obj in walk(resolve(*key(root)), resolve):
                frozen[key(obj)] = obj
            if act == "export":
                return list(frozen.values())
            ensure(req.get("confirmed") is True, "请审阅并确认执行本机脚本")
            consents = {}
            for obj in frozen.values():
                vid = repo.version_id(*key(obj))
                origin = s.get(Origin, vid)
                reason = {"imported": "first_import", "generated": "generated"}.get(
                    origin.origin_kind, "critical"
                )
                consents[key(obj)] = (vid, digest(obj), reason)
                if reason != "critical":
                    s.add(
                        self.db.tables["t_run_consent"](
                            id=uid(),
                            version_id=vid,
                            content_hash=digest(obj),
                            reason=reason,
                            decision="accepted",
                            decided_at=now(),
                        )
                    )

        # All dialogs and scripts run outside write transactions. Confirmation is per node occurrence.
        def prompt(obj, args):
            accepted = confirm is not None and confirm(obj) is True
            vid, sha, _ = consents[key(obj)]
            with self.db.session(write=True) as tx:
                tx.add(
                    self.db.tables["t_run_consent"](
                        id=uid(),
                        version_id=vid,
                        content_hash=sha,
                        reason="critical",
                        decision="accepted" if accepted else "declined",
                        decided_at=now(),
                    )
                )
            return accepted

        runner = Runner(
            self.db.home,
            lambda u, v: frozen[(u, v)],
            confirm=prompt,
            on_event=req.get("_on_event") if callable(req.get("_on_event")) else None,
        )
        return runner.run(root, req.get("inputs", {}))


def ipc_progress(data):
    event = {"event": "progress", "data": data}
    sys.stdout.buffer.write((json.dumps(event, ensure_ascii=False) + "\n").encode())
    sys.stdout.buffer.flush()


def ipc_confirm(obj):
    event = {
        "event": "confirm",
        "uuid": obj["uuid"],
        "name": obj["name"],
        "version": obj["version"],
    }
    sys.stdout.buffer.write((json.dumps(event, ensure_ascii=False) + "\n").encode())
    sys.stdout.buffer.flush()
    try:
        return json.loads(sys.stdin.buffer.readline()).get("accepted") is True
    except (ValueError, AttributeError):
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["ipc", "demo", "list", "seed"])
    cmd = parser.parse_args().command
    try:
        app = Local(os.getenv("WF_CLIENT_HOME", str(Path.home() / ".workflow-local")))
        if cmd == "demo":
            app.action({"action": "seed"})
            req = dict(
                action="run",
                uuid=examples()[-1]["uuid"],
                version="1.0.0",
                confirmed=True,
                inputs={"text": "  hello    本地工作流  "},
            )
        elif cmd == "ipc":
            req = json.loads(sys.stdin.buffer.readline())
            if req.get("action") == "run":
                req["_on_event"] = ipc_progress
        else:
            req = {"action": cmd}
        handler = (
            ipc_confirm if cmd == "ipc" and req.get("interactive") is True else None
        )
        result = {"ok": True, "data": app.action(req, confirm=handler)}
    except Exception as exc:
        result = {"ok": False, "error": str(exc)[:500]}
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode())
    if not result["ok"] and cmd != "ipc":
        sys.exit(1)


if __name__ == "__main__":
    main()
