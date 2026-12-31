"""Delete one visible resource from this account's local library only."""

from sqlalchemy import delete, select, update

from client.engine.drafts import read_document
from client.engine.latest import _remove, _remove_permits
from shared.protocol import ensure, key, text


def _draft_uses(document, uuid):
    # The editor stores the canvas directly, older drafts wrapped its nodes.
    graph = document.get("graph") or []
    if isinstance(graph, dict):
        graph = graph.get("nodes", [])
    groups = [graph]
    flows = document.get("generatedWorkflows")
    if isinstance(flows, list):
        groups.extend(flow.get("nodes") for flow in flows if isinstance(flow, dict))
    return any(
        isinstance(node, dict) and node.get("uuid") == uuid
        for nodes in groups if isinstance(nodes, list) for node in nodes
    )


def _check_drafts(repo, target):
    draft = repo.tables["t_resource_draft"]
    directory = repo.root.parent / "drafts"
    resource = repo.tables["t_resource"]
    drafts = select(draft, resource.resource_type).join(resource, resource.id == draft.resource_id)
    for row, kind in repo.session.execute(drafts):
        ensure(row.resource_id != target["resource_id"],
               "该资源有未保存的草稿，请先进入编辑页保存或丢弃草稿。")
        if kind == "step" or target["kind"] == "assistant" or kind == target["kind"]:
            continue
        try:
            doc = read_document(directory, row)
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法检查草稿「{row.title}」的引用，请先修复或丢弃该草稿。") from exc
        ensure(not _draft_uses(doc, target["uuid"]),
               f"草稿「{row.title}」仍在引用该资源，请先移除引用或丢弃该草稿。")


def remove_resource(app, req):
    """Recheck selection, ownership and every incoming link under one write lock."""
    ensure(text(req.get("uuid")) and text(req.get("version")), "请选择要删除的资源版本")
    with app.db.session(write=True) as s:
        repo = app.db.resources(s)
        catalog = repo.catalog()
        target = next((r for r in catalog if key(r) == key(req)), None)
        ensure(target, "资源已更新或不可见，请刷新后重新选择。")
        imported = target["origin"] == "imported"
        ensure(imported or (target["owner"] == app.owner
                            and target["origin"] in ("local", "generated")),
               "没有权限删除该资源。")
        _check_drafts(repo, target)

        tables = repo.tables
        version, origin = tables["t_resource_version"], tables["t_local_origin"]
        identity = target["resource_id"]
        # Old heads can still be pinned by an incompatible or signed parent.
        # Never delete only the latest head and accidentally expose an older one.
        family = s.execute(
            select(version.id, origin.origin_kind)
            .outerjoin(origin, origin.version_id == version.id)
            .where(version.resource_id == identity)
        ).all()
        kinds = {"imported"} if imported else {"local", "generated"}
        ensure(all(kind in kinds for _, kind in family), "此资源包含来源不一致的版本，请先核对。")
        ids = {vid for vid, _ in family}
        links = []
        for kind in ("workflow", "assistant"):
            node = tables[f"t_{kind}_node"]
            links.extend(s.execute(
                select(node.parent_id, node.child_id).where(node.child_id.in_(ids))
            ).all())

        files = []
        if imported:
            # Keep exact bytes and dependency state needed by other signed roots.
            # Only directly downloaded copies can be removed from the library.
            state = tables["t_remote_state"]
            ids = set(s.scalars(select(state.version_id).where(
                state.version_id.in_(ids), state.can_execute == 1
            )))
            keep = ids.intersection(child for _, child in links)
            if keep:
                _remove_permits(repo, keep, files)
                s.execute(update(state).where(state.version_id.in_(keep)).values(can_execute=0))
                ids -= keep
        elif links:
            parents = {parent for parent, _ in links}
            names = [f"「{r['name']}」" for r in catalog if r["id"] in parents]
            label = "、".join(names[:4]) or "其他流程或助手"
            raise ValueError(f"{label}仍在引用该资源，请先移除引用。")

        _remove(repo, ids, files)
        if not s.scalar(select(version.id).where(version.resource_id == identity).limit(1)):
            resource = tables["t_resource"]
            s.execute(delete(resource).where(resource.id == identity))
