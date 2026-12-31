"""Keep one editable head per local identity, without changing published hashes."""

from collections import defaultdict
import re
import shutil
from uuid import UUID

from sqlalchemy import delete, event, select, update

from shared.database import now
from shared.protocol import key, validate


def version_number(row):
    return tuple(map(int, row["version"].split(".")))


def latest_rows(rows):
    """Filter after access checks, comparing numeric versions, not timestamps."""
    heads = {}
    for row in rows:
        old = heads.get(row["uuid"])
        if old is None or version_number(row) > version_number(old):
            heads[row["uuid"]] = row
    return [r for r in rows if heads[r["uuid"]] is r]


def _links(repo):
    links = defaultdict(set)
    for kind in ("workflow", "assistant"):
        node = repo.tables["t_" + kind + "_node"]
        for parent, child in repo.session.execute(select(node.parent_id, node.child_id)):
            links[parent].add(child)
    return links


def _interface(schema):
    # Titles and descriptions may change without affecting the graph. Preserve
    # file formats, sensitive fields, required inputs and other constraints.
    result = {k: v for k, v in schema.items() if k not in ("title", "description")}
    if "properties" in result:
        result["properties"] = {k: _interface(v) for k, v in result["properties"].items()}
    if isinstance(result.get("items"), dict):
        result["items"] = _interface(result["items"])
    return result


def _updated_spec(repo, row, heads, origins, clear_category):
    spec = repo.load(*key(row))
    if clear_category:
        spec.pop("category", None)
    changed = clear_category
    for node in spec.get("nodes", []):
        child = heads[node["uuid"]]
        if child["version"] == node["version"] or child["status"] != "ready":
            continue
        if origins.get(child["id"]) not in ("local", "generated"):
            continue
        before, after = repo.load(*key(node)), repo.load(*key(child))
        if all(_interface(before[k]) == _interface(after[k])
               for k in ("input_schema", "output_schema")):
            node["version"] = child["version"]
            changed = True
    if not changed:
        return None
    major, minor, patch = version_number(row)
    spec["version"] = f"{major}.{minor}.{patch + 1}"
    spec["changelog"] = "移除本机分类" if clear_category else "同步本机依赖"
    validate(spec, repo.load)
    return spec


def _advance(repo, row, heads, origins, clear_category):
    """Rebuild indices via the normal save path. Never patch a signed manifest."""
    try:
        spec = _updated_spec(repo, row, heads, origins, clear_category)
    except (KeyError, ValueError):
        if clear_category:
            raise  # Explicit changes must succeed together or roll back.
        # A damaged manifest or missing script must not block other resources.
        # Leave this graph and its exact dependencies in place for repair.
        return row
    if not spec:
        return row
    vid = repo.save(spec, row["owner"])
    origin = origins[row["id"]]
    repo.session.add(repo.tables["t_local_origin"](
        version_id=vid, origin_kind=origin, recorded_at=now()
    ))
    repo.session.flush()
    origins[vid] = origin
    return dict(row, id=vid, version=spec["version"])


def compact(repo, owner, saved_base=None, *, clear_categories=frozenset()):
    """Run inside the caller's write transaction, including on legacy upgrade."""
    s, tables = repo.session, repo.tables
    rows = repo.list()
    heads = {row["uuid"]: row for row in latest_rows(rows)}
    if len(rows) == len(heads) and not clear_categories:
        return
    origin = tables["t_local_origin"]
    origins = dict(s.execute(select(origin.version_id, origin.origin_kind)).all())
    links = _links(repo)
    old = [r for r in rows if r is not heads[r["uuid"]]]
    damaged = set()
    for uuid in {r["uuid"] for r in old}:
        try:
            repo.load(*key(heads[uuid]))
        except (KeyError, ValueError):
            # Never delete the last intact copy in a damaged workspace.
            damaged.add(uuid)
    retired = {r["id"] for r in old if r["uuid"] not in damaged}
    # Apply metadata and dependency changes in one revision per resource.
    for kind in ("step", "workflow", "assistant"):
        for uuid, row in heads.items():
            vid = row["id"]
            clear_category = vid in clear_categories
            if (row["kind"] != kind or not (clear_category or links[vid] & retired)
                    or row["owner"] != owner or row["status"] != "ready"
                    or origins.get(vid) not in ("local", "generated")):
                continue
            updated = _advance(repo, row, heads, origins, clear_category)
            if updated is not row:
                heads[uuid] = updated
                retired.add(vid)

    # A signed dependency-only download can be newer than an independently
    # authorized entry. Never promote it to a runnable root or remove that root.
    state = tables["t_remote_state"]
    direct = set(s.scalars(select(state.version_id).where(state.can_execute == 1)))
    keep = {r["id"] for r in heads.values()}
    imported = [r for r in rows if r["id"] in direct and origins.get(r["id"]) == "imported"]
    keep.update(r["id"] for r in latest_rows(imported))
    keep.update(r["id"] for r in rows
                if r["uuid"] in damaged or origins.get(r["id"]) in (None, "unknown"))

    draft = tables["t_resource_draft"]
    previous = {r["id"]: r for r in rows if r["id"] in retired}
    files = []
    # Rebind unsaved edits when their parent changed automatically. Drop only
    # the editor slot explicitly committed by this save.
    for doc in s.scalars(select(draft).order_by(draft.updated_at.desc())):
        base = previous.get(doc.base_version_id)
        if not base:
            continue
        head = heads[base["uuid"]]
        slot = head["kind"] + "-" + head["id"]
        if saved_base == key(base):
            files.append(("drafts", doc.workspace_path))
            s.delete(doc)
        elif not s.get(draft, slot):
            doc.id, doc.base_version_id = slot, head["id"]
        else:
            keep.add(base["id"])
        s.flush()

    links = _links(repo)
    pending = list(keep)
    while pending:
        children = links[pending.pop()] - keep
        keep.update(children)
        pending.extend(children)
    _remove(repo, retired - keep, files)


def _remove_permits(repo, batch, files):
    permit = repo.tables["t_execution_permit"]
    affected = permit.root_version_id.in_(batch)
    files.extend(("proofs", name) for name in repo.session.scalars(
        select(permit.proof_key).where(affected)) if name)
    repo.session.execute(delete(permit).where(affected))


def _remove(repo, obsolete, files):
    """Respect RESTRICT constraints. Keep transfer audit rows and their hashes."""
    s, t = repo.session, repo.tables
    ids = list(obsolete)
    # Remove every obsolete parent link before removing any child parameters.
    for start in range(0, len(ids), 500):
        batch = ids[start:start + 500]
        for kind in ("assistant", "workflow"):
            for suffix in ("mapping", "edge", "node"):
                model = t[f"t_{kind}_{suffix}"]
                s.execute(delete(model).where(model.parent_id.in_(batch)))
    for start in range(0, len(ids), 500):
        batch = ids[start:start + 500]
        transfer = t["t_resource_transfer"]
        s.execute(update(transfer).where(transfer.local_version_id.in_(batch))
                  .values(local_version_id=None))
        _remove_permits(repo, batch, files)
        source, param = t["t_parameter_source"], t["t_resource_parameter"]
        params = select(param.id).where(param.version_id.in_(batch))
        s.execute(delete(source).where(source.parameter_id.in_(params)))
        for name in ("run_consent", "remote_state", "local_origin", "resource_tag",
                     "resource_scenario", "resource_parameter", "script_file",
                     "step_requirement", "step_wheel", "step_platform", "step_dependency",
                     "step_capability", "step_version"):
            model = t["t_" + name]
            s.execute(delete(model).where(model.version_id.in_(batch)))
        version = t["t_resource_version"]
        s.execute(delete(version).where(version.id.in_(batch)))

    @event.listens_for(s, "after_commit", once=True)
    def cleanup(_):
        for vid in ids:
            try:
                if str(UUID(vid)) == vid:
                    shutil.rmtree(repo.root / vid, ignore_errors=True)
            except ValueError:
                continue
        for folder, name in files:
            directory = repo.root.parent / folder
            if (not directory.is_symlink() and not directory.is_junction()
                    and re.fullmatch(r"[0-9a-f-]+\.json", name)):
                try:
                    (directory / name).unlink(missing_ok=True)
                except OSError:
                    pass  # Commit already succeeded. Never report a failed save.
