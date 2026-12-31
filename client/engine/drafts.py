"""Private scratch documents, never included in the resource export graph."""

import json
from pathlib import Path
from uuid import UUID

from sqlalchemy import event, select

from shared.database import now, uid
from shared.files import publish
from shared.protocol import canonical, ensure


def _path(directory, row):
    ensure(
        not directory.is_symlink() and not directory.is_junction()
        and Path(row.workspace_path).name == row.workspace_path
        and row.workspace_path.endswith(".json"),
        "草稿路径无效",
    )
    path = directory / row.workspace_path
    ensure(not path.is_symlink(), "草稿文件不能是软链接")
    return path


def read_document(directory, row):
    document = json.loads(_path(directory, row).read_bytes())
    ensure(isinstance(document, dict), "草稿内容无效")
    return document


def clear_draft_category(repo, name):
    """Keep unfinished edits, including generated children, on category removal."""
    directory = repo.root.parent / "drafts"
    session = repo.session
    old, new = [], []

    def discard(paths):
        for path in paths:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass  # Committed drafts already point at complete new files.

    event.listen(session, "after_commit", lambda _: discard(old), once=True)
    event.listen(session, "after_rollback", lambda _: discard(new), once=True)
    for row in session.scalars(select(repo.tables["t_resource_draft"])):
        try:
            doc = read_document(directory, row)
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法检查草稿「{row.title}」的分类，请先修复或丢弃该草稿。") from exc
        resources = [doc]
        for field in ("generatedWorkflows", "generatedSteps"):
            if isinstance(doc.get(field), list):
                resources.extend(r for r in doc[field] if isinstance(r, dict))
        changed = False
        for resource in resources:
            category = resource.get("category")
            if isinstance(category, str) and category.strip() == name:
                resource.pop("category")
                changed = True
        if changed:
            old.append(directory / row.workspace_path)
            row.workspace_path = uid() + ".json"
            row.revision_no += 1
            row.updated_at = now()
            new.append(directory / row.workspace_path)
            publish(new[-1], canonical(doc))


def draft(app, req):
    db, action = app.db, req["action"]
    kind, base = req["kind"], req.get("base")
    ensure(kind in {"step", "workflow", "assistant"}, "草稿类型无效")
    Resource = db.tables["t_resource"]
    Version = db.tables["t_resource_version"]
    Draft = db.tables["t_resource_draft"]
    directory = db.home / "drafts"
    ensure(not directory.is_symlink() and not directory.is_junction(), "草稿目录不能是软链接")
    previous = None
    with db.session(write=action != "draftGet") as s:
        # One autosave slot for each new kind and for each specific revision.
        version = None
        if base is not None:
            version = (
                s.query(Version)
                .join(Resource, Resource.id == Version.resource_id)
                .filter(
                    Resource.owner_uuid == app.owner,
                    Resource.resource_type == kind,
                    Resource.resource_uuid == base["uuid"],
                    Version.version_no == base["version"],
                )
                .one_or_none()
            )
            if not version and action == "draftDelete":
                return None  # Older editors clean the draft after saving.
            ensure(version, "找不到本地原始版本")
        slot = kind + "-" + (version.id if version else "new")
        row = s.get(Draft, slot)
        if action == "draftGet":
            if not row:
                return None
            return dict(document=read_document(directory, row), updated_at=row.updated_at)
        if row:
            previous = _path(directory, row)
        if action == "draftDelete":
            if not row:
                return None
            res = s.get(Resource, row.resource_id)
            s.delete(row)
            s.flush()
            if (
                not version
                and not s.query(Version).filter_by(resource_id=res.id).first()
            ):
                s.delete(res)
        elif action == "draftPut":
            doc = req["document"]
            ensure(
                isinstance(doc, dict) and str(UUID(doc["uuid"])) == doc["uuid"],
                "草稿标识无效",
            )
            # Autosave the complete canvas, including partially edited loop
            # groups. Validate their membership on compile, debug and save.
            document = canonical(doc)
            ensure(len(document) <= 16 * 1024**2, "草稿超过 16 MB")
            if not row:
                if version:
                    res = s.get(Resource, version.resource_id)
                else:
                    ensure(
                        not s.query(Resource)
                        .filter_by(resource_uuid=doc["uuid"])
                        .first(),
                        "此资源已保存，请编辑为新版本",
                    )
                    res = Resource(
                        id=uid(),
                        owner_uuid=app.owner,
                        resource_type=kind,
                        resource_uuid=doc["uuid"],
                        created_at=now(),
                    )
                    s.add(res)
                    s.flush()
                row = Draft(
                    id=slot,
                    resource_id=res.id,
                    base_version_id=version.id if version else None,
                    revision_no=0,
                )
                s.add(row)
            else:
                res = s.get(Resource, row.resource_id)
            ensure(res.resource_uuid == doc["uuid"], "草稿已在其他窗口更改，请重新打开")
            row.workspace_path = uid() + ".json"
            row.title = (doc.get("name") or "").strip() or "未命名"
            row.revision_no += 1
            row.updated_at = now()
            directory.mkdir(mode=0o700, exist_ok=True)
            s.flush()
            publish(directory / row.workspace_path, document)
        else:
            raise ValueError("草稿操作无效")
    if previous:
        previous.unlink(missing_ok=True)
    return None
