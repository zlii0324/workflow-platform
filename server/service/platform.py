from werkzeug.security import check_password_hash, generate_password_hash

from server.database.models import now, uid
from shared.protocol import digest, ensure, key, text, validate, walk


def allow(test, message="操作未获授权"):
    if not test:
        raise PermissionError(message)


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
    name = data["login"].strip().lower()
    ensure(
        name and text(data["display_name"]) and len(data["password"]) >= 8,
        "账号、姓名必填，密码至少 8 位",
    )
    user = r.add(
        "user",
        id=uid(),
        user_uuid=uid(),
        login_name=name,
        display_name=data["display_name"],
        employee_no=data.get("employee_no") or None,
        password_hash=generate_password_hash(data["password"]),
        is_active=1,
        created_at=now(),
        updated_at=now(),
    )
    r.add(
        "user_role",
        user_id=user.id,
        role_id="admin" if admin else "member",
        created_at=now(),
    )
    return user


def authenticate(r, data):
    user = r.one("user", login_name=data["login"].strip().lower())
    allow(
        user
        and user.is_active
        and check_password_hash(user.password_hash, data["password"]),
        "账号或密码错误",
    )
    r.audit(user, "login", "user", user.id)
    return user


def can(r, user, action):
    return any(
        r.one("role_permission", role_id=row.role_id, permission_id=action)
        for row in r.find("user_role", user_id=user.id)
    )


def public(r, user):
    return dict(
        id=user.id,
        uuid=user.user_uuid,
        login=user.login_name,
        display_name=user.display_name,
        employee_no=user.employee_no,
        is_active=bool(user.is_active),
        admin=can(r, user, "manage"),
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
        result = []
        for row in self.repo.list():
            v = self.r.get("resource_version", row["id"])
            if self.visible(v):
                cur = self.r.latest(v.id)
                row["review"] = cur.status if cur else "unreviewed"
                result.append(row)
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

    def manage(self, vid, op, data):
        r = self.r
        v = r.get("resource_version", vid)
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
            allow(self.admin or self.owner(v))
            who = r.get("user", data["user_id"])
            fields = dict(
                resource_id=v.resource_id, user_id=who.id, permission_id="execute"
            )
            row = r.one("resource_permission", **fields)
            if data.get("revoke") is True:
                if row:
                    r.remove(row)
            elif not row:
                allow(self.approved(v), "需先完成版本审核")
                r.add(
                    "resource_permission",
                    **fields,
                    granted_by=self.user.id,
                    granted_at=now(),
                )
            r.audit(
                self.user,
                "revoke" if data.get("revoke") is True else "share",
                "resource_user",
                v.resource_id + "/" + who.id,
            )
            return
        elif op == "disable":
            allow(self.admin or self.owner(v))
            v.status = "disabled"
            v.updated_at = now()
            for item in r.find("distribution_item", version_id=vid):
                ticket = r.one("download_ticket", distribution_id=item.distribution_id)
                if ticket and not (ticket.consumed_at or ticket.revoked_at):
                    ticket.revoked_at = now()
                    ticket.revoke_reason = "version disabled"
        elif op == "delegate":
            allow(self.admin or self.visible(v))
            path = data["path"]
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
                allow(self.approved(target))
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
        items = {}
        paths = []
        limit = 604800
        for path, spec in walk(self.spec(root), self.repo.load):
            v = self.r.get("resource_version", self.repo.version_id(*key(spec)))
            allow(v.status == "ready" and self.approved(v), "含未审核或已停用版本")
            policy = self.r.get("execution_policy", v.id)
            limit = min(limit, policy.offline_seconds)
            res = self.r.get("resource", v.resource_id)
            gid = None
            if self.admin:
                basis = "admin"
            elif self.owner(v):
                basis = "owner"
            elif self.shared(v):
                basis = "direct"
            else:
                grant = self.r.one(
                    "dependency_grant",
                    root_version_id=vid,
                    node_path=path,
                    target_version_id=v.id,
                    revoked_at=None,
                )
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
                owner=self.r.get("user", res.owner_id).user_uuid,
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
        return items, paths, limit


def edit_user(platform, user_id, data):
    from server.schema.user import changes

    allow(platform.admin)
    r = platform.r
    user = r.get("user", user_id)
    allow(not can(r, user, "manage"), "此接口不能变更管理员")
    updates = changes(data)
    for field, value in updates.items():
        setattr(user, field, value)
    user.updated_at = now()
    r.audit(platform.user, "update" if user.is_active else "disable", "user", user.id)
    return public(r, user)
