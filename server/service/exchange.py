"""Caller-selected versions, owner grants and scoped directory lookup."""

import re
from uuid import UUID

from server.service.departments import department_ids, list_departments
from server.service.platform import allow, can
from shared.protocol import digest, ensure, key, text, walk


def preflight(p, manifest):
    """Never disclose the server digest or metadata of an inaccessible version."""
    allow(can(p.r, p.user, "publish"))
    ensure(isinstance(manifest, list) and 1 <= len(manifest) <= 3031, "上传清单无效")
    seen = set()
    results = []
    for item in manifest:
        ensure(
            type(item) is dict and set(item) == {"uuid", "version", "hash", "kind"},
            "预检仅允许版本标识、类型和内容摘要",
        )
        uuid, version = key(item)
        ensure(
            isinstance(uuid, str)
            and str(UUID(uuid)) == uuid
            and text(version)
            and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            and item["kind"] in ("step", "workflow", "assistant")
            and re.fullmatch(r"[0-9a-f]{64}", item["hash"]),
            "预检字段无效",
        )
        ensure(key(item) not in seen, "清单存在重复版本")
        seen.add(key(item))
        res = p.r.one("resource", resource_uuid=uuid)
        ver = res and p.r.one(
            "resource_version", resource_id=res.id, version_no=version
        )
        if not res:
            status = "missing"
        elif (not ver and res.owner_id != p.user.id) or (
            ver and (ver.status != "ready" or not p.visible(ver))
        ):
            status = "forbidden"
        elif res.resource_type != item["kind"] or (
            ver and ver.content_hash != item["hash"]
        ):
            status = "conflict"
        else:
            status = "reuse" if ver else "missing"
        results.append(dict(uuid=uuid, version=version, status=status))
    return results


def publish(p, manifest, items):
    """Recheck under the writer lock. The last manifest entry is the requested root."""
    statuses = preflight(p, manifest)
    allow(all(i["status"] != "forbidden" for i in statuses), "含不可用或无权引用的版本")
    ensure(
        all(i["status"] != "conflict" for i in statuses), "同版本内容冲突，请创建新版本"
    )
    ensure(isinstance(items, list) and len(items) <= len(manifest), "上传内容超出范围")
    submitted = {key(obj): obj for obj in items}
    refs = {key(m): m for m in manifest}
    ensure(
        len(submitted) == len(items) and submitted.keys() <= refs.keys(),
        "上传内容与清单不符",
    )
    for k, obj in submitted.items():
        ensure(digest(obj) == refs[k]["hash"], "预检后内容发生变化，请重新确认")
    missing = [key(item) for item in statuses if item["status"] == "missing"]
    ensure(set(missing) <= submitted.keys(), "未勾选所有缺失版本")
    if missing:
        p.upload([submitted[k] for k in missing])
    # Reject orphan submissions before committing. Validate the graph from the
    # immutable server copies, including concurrently reused definitions.
    root = p.repo.load(*key(manifest[-1]))
    closure = {key(obj) for _, obj in walk(root, p.repo.load)}
    ensure(closure == refs.keys(), "执行清单缺少依赖或含无关版本")
    ids = [p.repo.version_id(*key(m)) for m in manifest]
    return dict(
        ids=ids, id=ids[-1], uploaded=len(missing), reused=len(ids) - len(missing)
    )


def library(p):
    result = []
    high_risk = {
        policy.version_id for policy in p.r.find("execution_policy", risk_level="high")
    }
    for row in p.rows():
        spec = p.repo.load(*key(row))
        result.append(
            dict(
                row,
                owned=row["owner"] == p.user.id,
                high_risk=bool(high_risk)
                and any(
                    p.repo.version_id(*key(obj)) in high_risk
                    for _, obj in walk(spec, p.repo.load)
                ),
                owner_name=p.r.get("user", row["owner"]).display_name,
                category=spec.get("category", "general"),
                tags=spec.get("tags", []),
                scenarios=spec["scenarios"],
                input_schema=spec["input_schema"],
                output_schema=spec["output_schema"],
            )
        )
    return result


def recipient(user):
    return dict(
        id=user.id,
        login=user.login_name,
        display_name=user.display_name,
        employee_no=user.employee_no,
        **({"department_id": user.department_id} if user.department_id else {}),
    )


def recipients(p, vid, query):
    """Exact account/employee number/name matches for owners, never a user directory."""
    v = p.r.get("resource_version", vid)
    allow(
        p.owner(v) and v.status == "ready" and p.approved(v),
        "仅已审核版本的所有者可以查询共享对象",
    )
    scope = None
    offset = 0
    if isinstance(query, dict):
        ensure(set(query) <= {"department_id", "offset", "search"}, "部门筛选条件无效")
        scope = department_ids(p.r, query.get("department_id"), active=True)
        offset = query.get("offset", 0)
        ensure(type(offset) is int and 0 <= offset <= 2**31 - 1, "分页位置无效")
        query = query.get("search", "")
    ensure(
        isinstance(query, str) and len(query) <= 4000, "请输入有效的账号、姓名或工号"
    )
    terms = set(re.split(r"[\s,，;；]+", query.strip())) - {""}
    ensure(terms or (scope and not query.strip()), "请输入账号、姓名或工号，或选择部门")
    ensure(len(terms) <= 100, "每次查询最多 100 个账号或工号")
    users = p.r.find_recipients(p.user.id, terms, query.strip(), scope, offset)
    return dict(items=[recipient(u) for u in users[:100]], has_more=len(users) > 100)


def access(p, vid):
    root = p.r.get("resource_version", vid)
    allow(p.visible(root))
    recipients = []
    if p.owner(root):
        for row in p.r.find(
            "resource_permission", resource_id=root.resource_id, permission_id="execute"
        ):
            recipients.append(recipient(p.r.get("user", row.user_id)))
    paths = []
    for path, obj in walk(p.spec(root), p.repo.load):
        if not path:
            continue
        target = p.r.get("resource_version", p.repo.version_id(*key(obj)))
        own = p.owner(target)
        if not p.owner(root) and not own:
            continue  # A recipient must not learn unrelated paths or grants.
        visible = p.visible(target)
        review = p.r.latest(target.id)
        grant = p.r.one(
            "dependency_grant",
            root_version_id=vid,
            node_path=path,
            target_version_id=target.id,
            revoked_at=None,
        )
        paths.append(
            dict(
                path=path,
                owned=own,
                granted=bool(grant),
                name=obj["name"] if visible else "受限依赖",
                version=obj["version"] if visible else "",
                status=target.status if visible else "restricted",
                review=(
                    (review.status if review else "unreviewed")
                    if visible
                    else "restricted"
                ),
            )
        )
    response = dict(recipients=recipients, paths=paths)
    if p.owner(root) and root.status == "ready" and p.approved(root):
        response["departments"] = list_departments(p.r, active=True)
    return response


def change_access(p, vid, op, body):
    root = p.r.get("resource_version", vid)
    revoke = body.get("revoke", False)
    ensure(type(revoke) is bool, "撤销标记无效")
    ids = body["user_ids" if op == "share" else "paths"]
    ensure(
        isinstance(ids, list)
        and 1 <= len(ids) <= (100 if op == "share" else 3030)
        and all(map(text, ids))
        and len(ids) == len(set(ids)),
        "请选择有效的授权范围",
    )
    if op == "share":
        allow(p.owner(root), "仅所有者可以共享资源")
        for recipient_id in ids:
            ensure(recipient_id != p.user.id, "无需向本人授权")
            p.manage(vid, "share", dict(user_id=recipient_id, revoke=revoke))
    else:
        allow(p.visible(root))
        resolved = dict(walk(p.spec(root), p.repo.load))
        for path in ids:
            p.manage(vid, "delegate", dict(path=path, revoke=revoke), resolved=resolved)
    return access(p, vid)
