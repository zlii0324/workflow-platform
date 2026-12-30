"""Private scratch documents, never included in the resource export graph."""

import json
from pathlib import Path
from uuid import UUID

from shared.database import now, uid
from shared.files import publish
from shared.protocol import canonical, ensure


def draft(app, req):
    db, action = app.db, req["action"]
    kind, base = req["kind"], req.get("base")
    ensure(kind in {"step", "workflow", "assistant"}, "草稿类型无效")
    Resource = db.tables["t_resource"]
    Version = db.tables["t_resource_version"]
    Draft = db.tables["t_resource_draft"]
    directory = db.home / "drafts"
    ensure(not directory.is_symlink(), "草稿目录不能是软链接")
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
        if row:
            ensure(
                Path(row.workspace_path).name == row.workspace_path
                and row.workspace_path.endswith(".json"),
                "草稿路径无效",
            )
            previous = directory / row.workspace_path
            ensure(not previous.is_symlink(), "草稿文件不能是软链接")
        if action == "draftGet":
            if not row:
                return None
            return dict(
                document=json.loads(previous.read_bytes()), updated_at=row.updated_at
            )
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
