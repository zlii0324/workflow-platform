"""Account-local category names and atomic removal from visible resources."""

from sqlalchemy import select, update

from client.engine.drafts import clear_draft_category
from client.engine.latest import compact
from shared.database import uid
from shared.protocol import ensure, key, text


def snapshot(repo):
    # A category in the SQL index alone can belong to a hidden dependency
    # or a superseded version. Only explicit names survive an empty group.
    category = repo.tables["t_category"]
    items = repo.catalog()
    names = {row["category"] for row in items}
    names.update(repo.session.scalars(select(category.code).where(category.is_explicit == 1)))
    return dict(items=items, categories=sorted(names - {"general", ""}))


def _category(repo, name):
    category = repo.tables["t_category"]
    row = repo.session.scalar(select(category).where(category.code == name))
    if not row:
        row = category(id=uid(), code=name, name=name)
        repo.session.add(row)
        repo.session.flush()
    return row


def categories(repo, owner, req):
    before = snapshot(repo)
    if req["action"] == "list":
        return before
    name = req.get("name")
    ensure(text(name), "请输入分类名称")
    name = name.strip()
    ensure(name != "general", "该名称为旧版未分类标识，请换一个名称")
    if req["action"] == "categoryCreate":
        ensure(len(name) <= 256 and not any(ord(c) < 32 for c in name),
               "分类名称最多 256 个字符，不能包含控制字符")
        ensure(name not in before["categories"], "该分类已存在")
        _category(repo, name).is_explicit = 1
        return snapshot(repo)

    ensure(req["action"] == "categoryDelete" and name in before["categories"],
           "该分类不存在，请刷新后重试")
    members = [row for row in before["items"] if row["category"] == name]
    expected = req.get("expected")
    ensure(
        isinstance(expected, list)
        and len(expected) == len(members)
        and all(isinstance(r, dict) and set(r) == {"uuid", "version"}
                and text(r["uuid"]) and text(r["version"]) for r in expected)
        and {key(r) for r in expected} == {key(r) for r in members},
        "分类中的资源已变化，请刷新后重新确认",
    )
    s = repo.session
    category = repo.tables["t_category"]
    version = repo.tables["t_resource_version"]
    row = s.scalar(select(category).where(category.code == name))
    if row:
        row.is_explicit = 0

    editable, imported = set(), []
    for item in members:
        if item["origin"] == "imported":
            imported.append(item["id"])
        else:
            ensure(item["owner"] == owner and item["origin"] in ("local", "generated")
                   and item["status"] == "ready", "分类中存在不可编辑的资源")
            editable.add(item["id"])
    if imported:
        # Local display only. Keep the signed manifest, digest and grants.
        default_id = _category(repo, "general").id
        for start in range(0, len(imported), 500):
            s.execute(update(version).where(version.id.in_(imported[start:start + 500]))
                      .values(category_id=default_id))
    if editable:
        compact(repo, owner, clear_categories=editable)
    clear_draft_category(repo, name)
    if row and not s.scalar(select(version.id).where(version.category_id == row.id).limit(1)):
        s.delete(row)
    after = snapshot(repo)
    ensure(name not in after["categories"], "分类移除失败，未保存更改")
    return after
