"""Local application API. The desktop main process is the only IPC consumer."""

import argparse
import json
import os
import sys
import threading
from pathlib import Path
from uuid import UUID

from sqlalchemy import select

from client.demos import NAMES, definitions, run_example
from client.engine.debug import Control, history
from client.engine.dependencies import available
from client.engine.latest import compact, latest_rows, version_number
from client.engine.runner import Runner
from client.engine.storage import ClientDatabase
from shared.database import now, uid
from shared.files import publish
from shared.protocol import digest, ensure, key, safe_schema, validate, walk


def _proposal_location(root, proposed, child):
    """Find the first use in graph order, counting saved nodes too."""
    for i, node in enumerate(root["nodes"], 1):
        item = proposed.get(key(node))
        if root["kind"] == "workflow":
            if item is child:
                return f"第 {i} 个步骤"
        elif item and item["kind"] == "workflow":
            if item is child:
                return f"第 {i} 个流程"
            for j, step in enumerate(item["nodes"], 1):
                if proposed.get(key(step)) is child:
                    return f"第 {i} 个流程的第 {j} 个步骤"
    return "生成资源"


class Local:
    def __init__(self, home):
        self.db = ClientDatabase(home)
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
        # Data-only upgrade, serialized with all writes to this account.
        with self.db.session(write=True) as session:
            conn = session.connection()
            if conn.exec_driver_sql("PRAGMA user_version").scalar() < 13:
                compact(self.db.resources(session), self.owner)
                conn.exec_driver_sql("PRAGMA user_version=13")

    def action(self, req, confirm=None):
        act = req["action"]
        resident = None
        loop = "loop" in req
        if loop or "resident" in req:
            ensure(
                act == "run" and req.get("interactive") is True
                and isinstance(req.get("_control"), Control) and callable(confirm)
                and not {"draft", "generatedSteps", "generatedWorkflows", "debug",
                         "remote", "connection"}.intersection(req),
                "常驻运行仅支持交互确认的已保存本机助手，不支持草稿、导入或调试",
            )
        if loop:
            ensure(req["loop"] is True and "resident" not in req, "循环运行模式无效")
        elif "resident" in req:
            choice = req["resident"]
            ensure(
                isinstance(choice, dict) and set(choice) == {"uuid", "version"}
                and all(isinstance(v, str) and v for v in choice.values()),
                "请明确选择常驻步骤及其版本",
            )
            resident = key(choice)
        if act == "llmContracts":
            # The planner has no executable source. Check every interface before
            # a paid implementation request. Never use this as save validation.
            contracts = req.get("contracts")
            ensure(isinstance(contracts, list) and 1 <= len(contracts) <= 12, "待校验步骤数量无效")
            for index, contract in enumerate(contracts, 1):
                ensure(
                    isinstance(contract, dict)
                    and set(contract) == {"input_schema", "output_schema"},
                    "步骤规划只接受输入和输出定义",
                )
                try:
                    safe_schema(contract["input_schema"])
                    safe_schema(contract["output_schema"], output=True)
                except ValueError as error:
                    raise ValueError(f"第 {index} 个新步骤的接口校验失败。{error}") from None
            return {"valid": True}
        draft_run = act == "run" and "draft" in req
        has_proposals = "generatedSteps" in req or "generatedWorkflows" in req
        if has_proposals:
            ensure(
                act in ("validate", "save") or draft_run,
                "生成资源仅可随草稿校验、调试或保存",
            )
        if act == "history":
            return history(self.db.home / "logs", key(req))
        if act in ("draftGet", "draftPut", "draftDelete"):
            from client.engine.drafts import draft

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
            from client.engine.exchange import dispatch

            return dispatch(self, req)
        if act == "run" and not draft_run and req.get("connection"):
            with self.db.session() as s:
                vid = self.db.resources(s).version_id(*key(req))
                origin = s.get(self.db.tables["t_local_origin"], vid)
                imported = origin and origin.origin_kind == "imported"
            if imported:
                from client.engine.exchange import dispatch

                return dispatch(self, req, confirm)
        with self.db.session(
            write=act
            not in ("get", "list", "export", "inspect", "llmCandidates", "validate")
        ) as s:
            repo = self.db.resources(s)
            Origin = self.db.tables["t_local_origin"]

            proposed = {}
            if has_proposals:
                from client.engine.generated import proposed_resources

                proposed = proposed_resources(req, repo)

            def resolve(u, v):
                if (u, v) in proposed:
                    return proposed[u, v]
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
                # Fetch provenance and current visibility together. Never expose
                # imported dependency-only versions as stand-alone resources.
                state = self.db.tables["t_remote_state"]
                allowed = select(state.version_id).where(
                    state.can_execute == 1, state.remote_status == "ready"
                )
                origins = dict(s.execute(
                    select(Origin.version_id, Origin.origin_kind).where(
                        Origin.origin_kind.in_(["local", "generated"])
                        | Origin.version_id.in_(allowed)
                    )
                ).all())
                return latest_rows([
                    dict(r, origin=origins[r["id"]])
                    for r in repo.list() if r["id"] in origins
                ])

            if act in ("validate", "save") or draft_run:
                root = req["draft"] if draft_run else req["spec"]
                for child in proposed.values():
                    try:
                        validate(child, resolve)
                    except (ValueError, KeyError, TypeError, AttributeError) as exc:
                        location = _proposal_location(root, proposed, child)
                        detail = (
                            str(exc) if isinstance(exc, ValueError)
                            else "缺少字段或字段类型不正确"
                        )
                        raise ValueError(f"{location}：{detail}") from exc
                validate(root, resolve)
            if act == "validate":
                return {"valid": True}
            if act == "llmCandidates":
                ensure(req["kind"] in ("workflow", "step"), "候选类型无效")
                kinds = {req["kind"]}
                if req["kind"] == "workflow" and req.get("includeSteps") is True:
                    kinds.add("step")
                platform = {"darwin": "macos", "win32": "windows"}.get(
                    sys.platform, sys.platform
                )
                candidates = []
                for row in catalog():
                    if row["kind"] not in kinds or row["origin"] == "imported":
                        continue
                    try:
                        spec = resolve(*key(row))
                        children = [child for _, child in walk(spec, resolve)]
                        for child in children:
                            validate(child, resolve)
                            ensure(
                                not child.get("platforms")
                                or platform in child["platforms"],
                                "系统不兼容",
                            )
                        ensure(available(self.db.home, children), "依赖不可用")
                    except (ValueError, KeyError, TypeError, OSError):
                        continue
                    fields = (
                        "uuid",
                        "version",
                        "kind",
                        "name",
                        "description",
                        "scenarios",
                        "category",
                        "tags",
                        "input_schema",
                        "output_schema",
                    )
                    candidates.append({k: spec[k] for k in fields if k in spec})
                return candidates
            if act == "list":
                return catalog()
            if act in ("save", "seed"):
                items = (
                    definitions(req.get("demo", "title"))
                    if act == "seed"
                    else [*proposed.values(), req["spec"]]
                )
                current = {r["uuid"]: r for r in catalog()}
                base = req.get("base") if act == "save" else None
                if base:
                    previous = current.get(root["uuid"])
                    ensure(previous and key(previous) == key(base),
                           "资源已更新，请重新打开后编辑")
                    ensure(version_number(root) > version_number(previous),
                           "请重新打开最新版后保存")
                for spec in items:
                    previous = current.get(spec["uuid"])
                    ensure(not previous or version_number(spec) >= version_number(previous),
                           "本机已有更新的资源，请刷新后使用最新版")
                    if act == "seed":
                        # Seed definitions resolve earlier items from this transaction.
                        validate(spec, resolve)
                    vid = repo.save(spec, self.owner)
                    if not s.get(Origin, vid):
                        s.add(
                            Origin(
                                version_id=vid,
                                origin_kind=(
                                    "generated"
                                    if key(spec) in proposed or req.get("generated")
                                    else "local"
                                ),
                                recorded_at=now(),
                            )
                        )
                        s.flush()
                compact(repo, self.owner, key(base) if base else None)
                rows = catalog()
                return (
                    rows
                    if act == "seed"
                    else next(row for row in rows if row["uuid"] == root["uuid"])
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
                        origin=origin.origin_kind,
                        hash=digest(obj),
                        critical=bool(obj.get("confirm_required") or any(
                            n.get("confirm_required") for n in obj.get("nodes", [])
                        )),
                        loops=[dict(id=n["id"], loop=n["loop"])
                               for n in obj.get("nodes", []) if "loop" in n],
                        publisher=origin.publisher_uuid or self.owner,
                        publisher_name=origin.publisher_name,
                        capabilities=permissions,
                        dependencies=obj.get("dependencies", []),
                    )
                return {"items": list(items.values())}
            ensure(act in ("run", "export"), "无效操作")
            if draft_run:
                root = req["draft"]
                ensure(key(root) == key(req), "调试版本不一致")
            else:
                root = repo.load(req["uuid"], req["version"])
            if act == "run" and req.get("remote"):
                from client.engine.sync import authorize

                ensure(
                    not draft_run and not req.get("debug", {}).get("mode"),
                    "导入版本不支持跳过节点",
                )
                resolve = authorize(self, s, repo, root, req["remote"])
            frozen = {}
            for path, obj in walk(root if draft_run else resolve(*key(root)), resolve):
                if draft_run and path:
                    ensure(key(root) != key(obj), "禁止草稿引用自身")
                frozen[key(obj)] = obj
            if act == "export":
                return list(frozen.values())
            if resident or loop:
                # resolve() above has verified the origin and status of every
                # version reachable from this exact saved assistant.
                ensure(root["kind"] == "assistant", "仅助手支持常驻运行")
                if loop:
                    ensure(
                        any(n.get("loop", {}).get("count") == 0 for n in root["nodes"]),
                        "请在助手中设置持续循环的流程",
                    )
                else:
                    ensure(
                        frozen.get(resident, {}).get("kind") == "step",
                        "所选常驻步骤版本未被该助手引用",
                    )
                for obj in frozen.values():
                    for field in ("capabilities", "permissions"):
                        permissions = obj.get(field, [])
                        if isinstance(permissions, dict):
                            permissions = [k for k, enabled in permissions.items() if enabled]
                        ensure(
                            isinstance(permissions, list)
                            and not {"desktop_control", "clipboard"}.intersection(permissions),
                            "常驻助手不能使用桌面控制或剪贴板",
                        )
            ensure(req.get("confirmed") is True, "请审阅并确认执行本机脚本")
            approved = req.get("approvedHashes")
            hashes = {k: digest(obj) for k, obj in frozen.items()}
            if approved is not None:
                ensure(
                    not draft_run and not req.get("remote") and req.get("interactive") is True
                    and approved == list(hashes.values()),
                    "执行范围已变化，请重新核对后运行",
                )
            # The desktop's one-time approval covers this immutable graph only.
            # Record each resource once, even when multiple nodes reuse it.
            preapproved = loop or approved is not None
            consents = {}
            for obj in frozen.values():
                if draft_run and (obj is root or key(obj) in proposed):
                    continue
                vid = repo.version_id(*key(obj))
                origin = s.get(Origin, vid)
                reason = {"imported": "first_import", "generated": "generated"}.get(
                    origin.origin_kind, "critical"
                )
                sha = hashes[key(obj)]
                consents[key(obj)] = (vid, sha)
                if preapproved or reason != "critical":
                    s.add(
                        self.db.tables["t_run_consent"](
                            id=uid(),
                            version_id=vid,
                            content_hash=sha,
                            reason=reason,
                            decision="accepted",
                            decided_at=now(),
                        )
                    )

        # All dialogs and scripts run outside write transactions.
        def prompt(obj, args):
            accepted = confirm is not None and confirm(obj) is True
            if draft_run and (key(obj) == key(root) or key(obj) in proposed):
                return accepted
            vid, sha = consents[key(obj)]
            with self.db.session(write=True) as tx:
                # A concurrent edit may have retired this frozen version.
                if not tx.get(self.db.tables["t_resource_version"], vid):
                    return accepted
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
            control=req.get("_control"),
            debug=dict(req.get("debug") or {}, draft=True) if draft_run else req.get("debug"),
            resident=resident,
            loop=loop,
            preapproved=preapproved,
            on_event=req.get("_on_event") if callable(req.get("_on_event")) else None,
        )
        result = runner.run(root, req.get("inputs", {}))
        return {} if resident or loop else result


def ipc_progress(data):
    event = {"event": "progress", "data": data}
    sys.stdout.buffer.write((json.dumps(event, ensure_ascii=False) + "\n").encode())
    sys.stdout.buffer.flush()


def ipc_confirm(obj, control):
    event = {
        "event": "confirm",
        "uuid": obj["uuid"],
        "name": obj["name"],
        "version": obj["version"],
    }
    sys.stdout.buffer.write((json.dumps(event, ensure_ascii=False) + "\n").encode())
    sys.stdout.buffer.flush()
    return control.confirmations.get() is True


def messages():
    # A single reader handles both confirmation replies and debug commands. Raw
    # reads avoid holding a Python BufferedReader lock at interpreter shutdown.
    pending = bytearray()
    while chunk := os.read(0, 65536):
        pending.extend(chunk)
        while (end := pending.find(b"\n")) >= 0:
            yield bytes(pending[:end])
            del pending[: end + 1]
    if pending:
        yield bytes(pending)


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("ipc")
    commands.add_parser("reader")
    commands.add_parser("list")
    for action in ("seed", "demo"):
        command = commands.add_parser(action)
        command.add_argument("demo", nargs="?", choices=NAMES, default="title")
        if action == "demo":
            command.add_argument("--output", type=Path, help="Excel 示例文件输出目录")
    args = parser.parse_args()
    cmd = args.command
    try:
        app = Local(os.getenv("WF_CLIENT_HOME", str(Path.home() / ".workflow-local")))
        if cmd == "reader":
            allowed = {"list", "get", "history", "inspect", "draftGet", "llmCandidates", "llmContracts", "validate"}
            for line in messages():
                try:
                    req = json.loads(line)
                    ensure(req["action"] in allowed, "此通道仅允许读取")
                    reply = {"ok": True, "data": app.action(req)}
                    raw = json.dumps(reply, ensure_ascii=False, allow_nan=False)
                except Exception as exc:
                    raw = json.dumps({"ok": False, "error": str(exc)[:500]})
                sys.stdout.buffer.write((raw + "\n").encode())
                sys.stdout.buffer.flush()
            return
        if cmd == "demo":
            data = run_example(app, args.demo, args.output)
        elif cmd == "ipc":
            handler = None
            stream = messages()
            req = json.loads(next(stream))
            if req.get("action") == "run":
                req["_on_event"] = ipc_progress
                if req.get("interactive") is True:
                    control = Control(paused=req.get("debug", {}).get("paused") is True)
                    req["_control"] = control
                    handler = lambda obj: ipc_confirm(obj, control)
                    threading.Thread(
                        target=control.listen, args=(stream,), daemon=True
                    ).start()
            data = app.action(req, confirm=handler)
        elif cmd == "seed":
            data = app.action({"action": cmd, "demo": args.demo})
        else:
            data = app.action({"action": cmd})
        result = {"ok": True, "data": data}
    except Exception as exc:
        result = {"ok": False, "error": str(exc)[:500]}
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode())
    if not result["ok"] and cmd != "ipc":
        sys.exit(1)


if __name__ == "__main__":
    main()
