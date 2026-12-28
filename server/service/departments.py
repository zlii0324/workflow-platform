"""Two-level department directory; membership is independent of resource grants."""

from server.database.models import uid
from shared.protocol import ensure, text


def require_department(r, department_id, *, active=False):
    ensure(text(department_id), "请选择有效的部门")
    department = r.one("department", id=department_id)
    ensure(department, "部门不存在，请刷新列表")
    if active:
        ensure(department.is_active, "部门已停用")
        if department.parent_id:
            ensure(
                r.get("department", department.parent_id).is_active, "一级部门已停用"
            )
    return department


def department_ids(r, department_id, *, active=False):
    """A primary selection includes its direct staff and all selected subgroups."""
    root = require_department(r, department_id, active=active)
    children = r.find("department", parent_id=root.id)
    return [root.id] + [d.id for d in children if not active or d.is_active]


def public(department):
    return dict(
        id=department.id,
        name=department.name,
        parent_id=department.parent_id,
        code=department.code,
        is_active=bool(department.is_active),
    )


def list_departments(r, *, active=False):
    rows = sorted(r.find("department"), key=lambda d: (d.name, d.code))
    if not active:
        return [public(row) for row in rows]
    # Only approved owners get this reduced list. Never expose member counts here.
    roots = {d.id for d in rows if d.is_active and not d.parent_id}
    return [
        dict(id=d.id, name=d.name, parent_id=d.parent_id)
        for d in rows
        if d.is_active and (not d.parent_id or d.parent_id in roots)
    ]


def save(p, fields, department_id=None):
    if not p.admin:
        raise PermissionError("仅管理员可以维护部门")
    ensure(
        fields and set(fields) <= {"name", "code", "parent_id", "is_active"},
        "部门字段不正确",
    )
    r = p.r
    row = require_department(r, department_id) if department_id else None
    name = fields.get("name", row.name if row else None)
    code = fields.get("code", row.code if row else None)
    parent_id = fields.get("parent_id", row.parent_id if row else None)
    active = fields.get("is_active", bool(row.is_active) if row else True)
    ensure(
        text(name) and len(name.strip()) <= 100 and name.strip().isprintable(),
        "请填写不超过 100 位的部门名称",
    )
    ensure(
        text(code)
        and len(code.strip().upper()) <= 64
        and code.strip().isprintable()
        and not any(c.isspace() for c in code.strip()),
        "部门编码必填，最多 64 位且不能含空白",
    )
    ensure(type(active) is bool, "部门状态必须为布尔值")
    name, code = name.strip(), code.strip().upper()
    if parent_id is not None:
        ensure(parent_id != department_id, "部门不能从属于自己")
        parent = require_department(r, parent_id)
        ensure(parent.parent_id is None, "仅允许一级和二级部门")
        ensure(
            parent.is_active or (not active and row and parent.id == row.parent_id),
            "上级部门已停用",
        )
        if row:
            ensure(
                not r.one("department", parent_id=row.id),
                "请先移走下属部门，再调整层级",
            )
    if row and not active:
        ensure(
            not r.one("department", parent_id=row.id, is_active=1),
            "请先停用或移走下属部门",
        )
    for key in ({"code": code}, {"name": name, "parent_id": parent_id}):
        other = r.one("department", **key)
        ensure(
            not other or other.id == department_id,
            "部门编码已存在" if "code" in key else "同一层级下已有该部门名称",
        )
    attrs = dict(code=code, name=name, parent_id=parent_id, is_active=int(active))
    if not row:
        row = r.add("department", id=uid(), **attrs)
        action = "create"
    else:
        action = (
            ("enable" if active else "disable") if row.is_active != active else "update"
        )
        for k, v in attrs.items():
            setattr(row, k, v)
    r.audit(p.user, action, "department", row.id)
    return public(row)


def delete(p, department_id):
    if not p.admin:
        raise PermissionError("仅管理员可以删除部门")
    r = p.r
    row = require_department(r, department_id)
    ensure(
        not r.one("department", parent_id=row.id),
        "尚有下属部门，请先移走或删除下属部门",
    )
    ensure(not r.one("user", department_id=row.id), "部门仍有成员，请先为成员调整部门")
    r.remove(row)
    r.audit(p.user, "delete", "department", department_id)
