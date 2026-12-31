import re

from sqlalchemy import select, update
from werkzeug.security import check_password_hash, generate_password_hash

from server.schema.user import changes, password
from server.service.departments import require_department
from shared.database import now, uid
from shared.protocol import digest, ensure, key, text, validate, walk


def allow(test, message="操作未获授权"):
    if not test:
        raise PermissionError(message)


def check_requirements(specs):
    """A pinned execution graph cannot require two versions of the same distribution."""
    versions = {}
    for spec in specs:
        if spec["kind"] != "step":
            continue
        for dep in spec.get("dependencies", []):
            name = re.sub(r"[-_.]+", "-", dep["name"]).lower()
            version = dep["version"]
            ensure(
                versions.setdefault(name, version) == version, f"依赖版本冲突：{name}"
            )


def bootstrap(r, login, pwd):
    if not r.one("role", code="admin"):
        for code, desc in [("admin", "管理员"), ("member", "普通用户")]:
            r.add("role", id=code, code=code, name=desc, description=desc)
        for code in ["publish", "execute", "manage"]:
            r.add("permission", id=code, code=code, name=code, description=code)
            for role in ["admin"] if code == "manage" else ["member", "admin"]:
                r.add("role_permission", role_id=role, permission_id=code)
    if not r.one("user_role", role_id="admin"):
        ensure(text(pwd), "首次启动需指定 WF_ADMIN_PASSWORD")
        create_user(r, dict(login=login, password=pwd, display_name="平台管理员"), True)


def create_user(r, data, admin=False):
    fields = dict(data)
    pwd = password(fields.pop("password", None))
    ensure("login" in fields and "display_name" in fields, "账号与姓名必填")
    fields = changes(fields)
    if fields.get("department_id") is not None:
        require_department(r, fields["department_id"], active=True)
    fields.setdefault("is_active", 1)
    user = r.add(
        "user",
        id=uid(),
        user_uuid=uid(),
        password_hash=generate_password_hash(pwd),
        created_at=now(),
        updated_at=now(),
        **fields,
    )
    r.add(
        "user_role",
        user_id=user.id,
        role_id="admin" if admin else "member",
        created_at=now(),
    )
    return user


def authenticate(r, data, session_id):
    login, pwd = data.get("login"), data.get("password")
    allow(text(login) and text(pwd), "账号或密码错误")
    user = r.one("user", login_name=login.strip().lower(), deleted_at=None)
    allow(
        user and user.is_active and check_password_hash(user.password_hash, pwd),
        "账号或密码错误",
    )
    r.audit(user, "login", "session", session_id)
    return user


def can(r, user, action):
    return any(
        r.one("role_permission", role_id=row.role_id, permission_id=action)
        for row in r.find("user_role", user_id=user.id)
    )


def public(r, user):
    return _profile(user, can(r, user, "manage"))


def public_users(r, members):
    # Resolve the same permission as can() once for the whole directory.
    role, permission = r.t["t_user_role"], r.t["t_role_permission"]
    stmt = (
        select(role.user_id)
        .join(permission, permission.role_id == role.role_id)
        .where(permission.permission_id == "manage")
    )
    managers = set(r.s.scalars(stmt))
    return [_profile(user, user.id in managers) for user in members]


def _profile(user, admin):
    return dict(
        id=user.id,
        uuid=user.user_uuid,
        login=user.login_name,
        display_name=user.display_name,
        employee_no=user.employee_no,
        department_id=user.department_id,
        is_active=bool(user.is_active),
        admin=admin,
    )


class Platform:
    def __init__(self, r, user):
        self.r, self.user = r, user
        self.admin = can(r, user, "manage")
        self.repo = r.resources

    def owner(self, v):
        return self.r.get("resource", v.resource_id).owner_id == self.user.id

    def visible(self, v):
        return (
            self.admin
            or self.owner(v)
            or (v.status == "ready" and self.approved(v) and self.shared(v))
        )

    def shared(self, v):
        return bool(
            self.r.one(
                "resource_permission",
                resource_id=v.resource_id,
                user_id=self.user.id,
                permission_id="execute",
            )
        )

    def approved(self, v):
        review = self.r.latest(v.id)
        return (
            review
            and review.status == "approved"
            and review.reviewed_hash == v.content_hash
        )

    def spec(self, v):
        res = self.r.get("resource", v.resource_id)
        return self.repo.load(res.resource_uuid, v.version_no)

    def rows(self):
        # Match visible() in a fixed number of queries, including versions
        # the caller cannot see. Grants span the resource, reviews do not.
        review = self.r.t["t_review"]
        latest = {}
        for vid, status, reviewed_hash in self.r.s.execute(
            select(review.version_id, review.status, review.reviewed_hash)
            .order_by(review.round_no.desc())
        ):
            latest.setdefault(vid, (status, reviewed_hash))
        shared = set()
        if not self.admin:
            permission = self.r.t["t_resource_permission"]
            grants = select(permission.resource_id).where(
                permission.user_id == self.user.id,
                permission.permission_id == "execute",
            )
            shared.update(self.r.s.scalars(grants))
        result = []
        for row in self.repo.list():
            status, reviewed_hash = latest.get(row["id"], ("unreviewed", None))
            if self.admin or row["owner"] == self.user.id or (
                row["resource_id"] in shared
                and row["status"] == "ready"
                and status == "approved"
                and reviewed_hash == row["content_hash"]
            ):
                result.append(dict(row, review=status))
        return result

    def upload(self, items):
        allow(can(self.r, self.user, "publish"))
        ensure(
            isinstance(items, list) and 1 <= len(items) <= 3031,
            "一次上传 1–3031 个版本",
        )

        def resolve(u, v):
            ver = self.r.get("resource_version", self.repo.version_id(u, v))
            allow(ver.status == "ready" and self.visible(ver))
            return self.repo.load(u, v)

        result = []
        for obj in sorted(
            items, key=lambda x: ["step", "workflow", "assistant"].index(x["kind"])
        ):
            validate(obj, resolve)
            check_requirements(spec for _, spec in walk(obj, self.repo.load))
            existing = self.r.one("resource", resource_uuid=obj["uuid"])
            if existing and existing.owner_id != self.user.id:
                # Third-party resources are referenced, never silently republished.
                allow(digest(resolve(*key(obj))) == digest(obj))
                vid = self.repo.version_id(*key(obj))
            else:
                vid = self.repo.save(obj, self.user.id)
            if not self.r.latest(vid):
                self.r.add(
                    "review",
                    id=uid(),
                    version_id=vid,
                    round_no=1,
                    submitted_by=self.user.id,
                    status="pending",
                    created_at=now(),
                )
            result.append(vid)
            self.r.audit(self.user, "upload", "version", vid)
        return result

    def manage(self, vid, op, data, *, resolved=None):
        r = self.r
        v = r.get("resource_version", vid)
        if op in ("share", "delegate"):
            ensure(type(data.get("revoke", False)) is bool, "撤销标记无效")
        if op not in ("share", "delegate") or data.get("revoke") is not True:
            ensure(v.status == "ready", "版本已停用")
        if op == "review":
            allow(self.admin)
            ensure(
                type(data["approved"]) is bool
                and type(data.get("high_risk", False)) is bool,
                "请提交布尔值",
            )
            row = r.latest(vid)
            ensure(
                row is not None and row.status == "pending",
                "仅审核待审版本，变更请发布新版本",
            )
            self.spec(v)  # verify immutable bytes without importing script
            row.reviewer_id = self.user.id
            row.reviewed_hash = v.content_hash
            row.reviewed_at = now()
            row.status = "approved" if data["approved"] else "rejected"
            high = data.get("high_risk", False)
            if data["approved"]:
                r.add(
                    "execution_policy",
                    version_id=vid,
                    risk_level="high" if high else "normal",
                    offline_seconds=0 if high else 604800,
                    updated_by=self.user.id,
                    updated_at=now(),
                )
        elif op == "share":
            owner_id = r.get("resource", v.resource_id).owner_id
            allow(self.admin or self.user.id == owner_id)
            who = r.get("user", data["user_id"])
            revoke = data.get("revoke", False)
            if not revoke:
                # Grants span versions. Recheck this version even on an idempotent retry.
                ensure(who.id != owner_id, "无需向资源所有者授权")
                allow(who.is_active and not who.deleted_at, "用户已停用或删除")
                allow(self.approved(v), "需先完成版本审核")
            fields = dict(
                resource_id=v.resource_id, user_id=who.id, permission_id="execute"
            )
            row = r.one("resource_permission", **fields)
            if revoke:
                if row:
                    r.remove(row)
            elif not row:
                r.add(
                    "resource_permission",
                    **fields,
                    granted_by=self.user.id,
                    granted_at=now(),
                )
            r.audit(
                self.user,
                "revoke" if revoke else "share",
                "resource_user",
                v.resource_id + "/" + who.id,
            )
            return
        elif op == "disable":
            allow(self.admin or self.owner(v))
            v.status = "disabled"
            v.updated_at = now()
            # Only outstanding tickets need revocation, not the entire history
            # of direct downloads, which were consumed at issue time.
            item, ticket = r.t["t_distribution_item"], r.t["t_download_ticket"]
            batches = select(item.distribution_id).where(item.version_id == vid)
            r.s.execute(
                update(ticket)
                .where(ticket.distribution_id.in_(batches),
                       ticket.consumed_at.is_(None), ticket.revoked_at.is_(None))
                .values(revoked_at=v.updated_at, revoke_reason="version disabled")
                .execution_options(synchronize_session=False)
            )
        elif op == "delegate":
            allow(self.admin or self.visible(v))
            path = data["path"]
            if resolved is None:
                resolved = dict(walk(self.spec(v), self.repo.load))
            ensure(path and path in resolved, "无效实例路径")
            target = r.get(
                "resource_version", self.repo.version_id(*key(resolved[path]))
            )
            allow(self.owner(target), "仅依赖所有者可授权")
            grant = r.one(
                "dependency_grant", root_version_id=vid, node_path=path, revoked_at=None
            )
            if data.get("revoke") is True:
                if grant:
                    grant.revoked_at = now()
                    grant.revoked_by = self.user.id
                    grant.revoke_reason = "owner revoked"
            elif not grant:
                allow(
                    self.approved(target) and target.status == "ready",
                    "依赖未审核或已停用",
                )
                r.add(
                    "dependency_grant",
                    id=uid(),
                    root_version_id=vid,
                    node_path=path,
                    target_version_id=target.id,
                    granted_by=self.user.id,
                    granted_at=now(),
                )
        else:
            raise KeyError("operation")
        r.audit(self.user, op, "version", vid)

    def snapshot(self, vid):
        """One authorization snapshot. Return specs in child-first order, with each path."""
        allow(can(self.r, self.user, "execute"))
        root = self.r.get("resource_version", vid)
        allow(self.visible(root))
        rows = self.repo.distribution_rows(vid, self.user.id)
        grants = {
            (g.node_path, g.target_version_id): g
            for g in self.r.find("dependency_grant", root_version_id=vid, revoked_at=None)
        }
        specs = {}

        def resolve(uuid, version):
            ref = (uuid, version)
            if ref not in specs:
                row = rows[ref]
                allow(
                    row.version.status == "ready" and row.status == "approved"
                    and row.reviewed_hash == row.version.content_hash
                    and row.offline_seconds is not None,
                    "含未审核或已停用版本",
                )
                specs[ref] = self.repo.distribution_spec(row)
            return specs[ref]

        items = {}
        paths = []
        limit = 604800
        uuid = self.r.get("resource", root.resource_id).resource_uuid
        for path, spec in walk(resolve(uuid, root.version_no), resolve):
            row = rows[key(spec)]
            res, v = row.resource, row.version
            limit = min(limit, row.offline_seconds)
            gid = None
            if self.admin:
                basis = "admin"
            elif res.owner_id == self.user.id:
                basis = "owner"
            elif row.shared_with:
                basis = "direct"
            else:
                grant = grants.get((path, v.id))
                allow(
                    path and grant and grant.granted_by == res.owner_id,
                    "缺少依赖授权 " + path,
                )
                basis = "delegated"
                gid = grant.id
            entry = dict(
                uuid=spec["uuid"],
                version=spec["version"],
                hash=v.content_hash,
                owner=row.user_uuid,
                owner_name=row.display_name,
            )
            items[v.id] = (entry, spec)
            if path:
                paths.append(
                    dict(
                        node_path=path,
                        target_version_id=v.id,
                        basis=basis,
                        grant_id=gid,
                    )
                )
        check_requirements(spec for _, spec in items.values())
        return items, paths, limit


def managed_user(platform, user_id, *, own_password=False):
    allow(platform.admin)
    r = platform.r
    user = r.one("user", id=user_id, deleted_at=None)
    ensure(user, "用户不存在或已删除")
    allow(
        (own_password and user.id == platform.user.id) or not can(r, user, "manage"),
        "此接口不能变更管理员",
    )
    return user


def edit_user(platform, user_id, data):
    user = managed_user(platform, user_id)
    updates = {
        field: value
        for field, value in changes(data).items()
        if getattr(user, field) != value
    }
    # updated_at also identifies the account revision for live desktop sessions.
    if not updates:
        return public(platform.r, user)
    if updates.get("department_id") is not None:
        require_department(platform.r, updates["department_id"], active=True)
    for field, value in updates.items():
        setattr(user, field, value)
    user.updated_at = now()
    action = "update"
    if "is_active" in updates:
        action = "enable" if user.is_active else "disable"
    platform.r.audit(platform.user, action, "user", user.id)
    return public(platform.r, user)


def reset_password(platform, user_id, data):
    user = managed_user(platform, user_id, own_password=True)
    ensure(set(data) == {"password"}, "仅支持重置密码")
    user.password_hash = generate_password_hash(password(data["password"]))
    user.updated_at = now()
    platform.r.audit(platform.user, "reset_password", "user", user.id)


def delete_user(platform, user_id):
    user = managed_user(platform, user_id)
    r = platform.r
    # Keep the UUID and all historical foreign keys. A reused login gets a new owner.
    user.deleted_at = user.updated_at = now()
    user.is_active = 0
    user.login_name = "deleted " + uid()
    user.employee_no = user.department_id = user.email = None
    user.display_name = "已删除用户"
    user.password_hash = "!"
    for table in ("user_role", "resource_permission"):
        for row in r.find(table, user_id=user.id):
            r.remove(row)
    r.audit(platform.user, "delete", "user", user.id)
