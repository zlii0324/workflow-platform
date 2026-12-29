"""Scope reviewed AI dependencies to their unsaved parent graph."""

from sqlalchemy import select

from shared.protocol import ensure, key


def _references(parent, limit):
    nodes = parent.get("nodes")
    ensure(isinstance(nodes, list) and 1 <= len(nodes) <= limit, "节点数量不合法")
    refs = set()
    for node in nodes:
        ensure(
            isinstance(node, dict)
            and isinstance(node.get("uuid"), str)
            and isinstance(node.get("version"), str),
            "生成资源的节点缺少版本引用",
        )
        refs.add(key(node))
    return refs


def proposed_resources(req, repo):
    """Index only direct children of the root or a proposed workflow.

    Never graft new code onto a saved workflow. Local.action validates the
    resulting graph against the same trusted resolver for validate/run/save.
    """
    steps = req.get("generatedSteps", [])
    flows = req.get("generatedWorkflows", [])
    ensure(isinstance(steps, list), "待保存步骤应为数组")
    ensure(isinstance(flows, list), "待保存流程应为数组")
    if not steps and not flows:
        return {}
    action = req["action"]
    root = req.get("draft") if action == "run" else req.get("spec")
    ensure(
        action in ("validate", "save", "run")
        and isinstance(root, dict)
        and isinstance(root.get("uuid"), str)
        and root.get("kind") == ("assistant" if flows else "workflow"),
        "仅允许为助手草稿补充流程，为流程草稿补充步骤",
    )
    identities = {root["uuid"]}

    def check(item, kind, refs):
        ensure(
            isinstance(item, dict)
            and item.get("kind") == kind
            and isinstance(item.get("uuid"), str)
            and item.get("version") == "1.0.0",
            "新增依赖的资源类型不正确或版本不是 1.0.0",
        )
        ensure(
            key(item) in refs and item["uuid"] not in identities,
            "生成资源未被引用或标识重复",
        )
        identities.add(item["uuid"])

    if flows:
        flow_refs = _references(root, 30)
        step_refs = set()
        for flow in flows:
            check(flow, "workflow", flow_refs)
            step_refs.update(_references(flow, 100))
    else:
        step_refs = _references(root, 100)
    for step in steps:
        check(step, "step", step_refs)
        ensure(
            step.get("confirm_required") is True
            and not step.get("idempotent")
            and not step.get("max_retries"),
            "新生成的步骤必须开启执行确认并关闭重试",
        )

    # Insert steps before their parent workflows. Check every UUID, regardless
    # of version, including identities reserved by imports and local drafts.
    proposed = {key(item): item for item in (*steps, *flows)}
    resource = repo.tables["t_resource"]
    uuids = [ref[0] for ref in proposed]
    for start in range(0, len(uuids), 900):
        conflict = repo.session.scalar(
            select(resource.id)
            .where(resource.resource_uuid.in_(uuids[start : start + 900]))
            .limit(1)
        )
        ensure(not conflict, "生成资源的标识已被使用，请刷新资源库并重新生成")
    return proposed
