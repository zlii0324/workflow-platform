"""Small ORM unit of work shared by API services. Caller owns transaction."""

from sqlalchemy import or_, select, update

from server.database.models import models, now, uid
from server.repository.resources import Resources


class Unit:
    def __init__(self, db, s):
        self.s = s
        self.t = models(s)
        self.resources = Resources(s, db.root, True)

    def get(self, table_name, pk):
        r = self.s.get(self.t["t_" + table_name], pk)
        if r is None:
            raise KeyError(table_name)
        return r

    def find(self, table_name, **filters):
        return list(
            self.s.scalars(select(self.t["t_" + table_name]).filter_by(**filters))
        )

    def one(self, table_name, **filters):
        return self.s.scalar(select(self.t["t_" + table_name]).filter_by(**filters))

    def add(self, table_name, **kw):
        obj = self.t["t_" + table_name](**kw)
        self.s.add(obj)
        self.s.flush()
        return obj

    def remove(self, r):
        self.s.delete(r)
        self.s.flush()

    def latest(self, vid):
        r = self.t["t_review"]
        return self.s.scalar(
            select(r).where(r.version_id == vid).order_by(r.round_no.desc()).limit(1)
        )

    def audit(self, user, action, kind, target):
        self.add(
            "audit_log",
            id=uid(),
            actor_id=user.id,
            action_code=action,
            target_type=kind,
            target_key=target,
            outcome="success",
            occurred_at=now(),
        )

    def find_recipients(self, owner_id, terms, query, scope, offset):
        user = self.t["t_user"]
        stmt = select(user).where(
            user.id != owner_id, user.deleted_at.is_(None), user.is_active == 1
        )
        if scope is not None:
            stmt = stmt.where(user.department_id.in_(scope))
        if terms:
            stmt = stmt.where(
                or_(
                    user.login_name.in_([v.lower() for v in terms]),
                    user.employee_no.in_(terms),
                    user.display_name == query,
                )
            )
        return list(
            self.s.scalars(stmt.order_by(user.login_name).offset(offset).limit(101))
        )

    def consume(self, ticket, stamp):
        t = self.t["t_download_ticket"]
        return (
            self.s.execute(
                update(t)
                .where(
                    t.ticket_uuid == ticket,
                    t.revoked_at.is_(None),
                    t.consumed_at.is_(None),
                    t.valid_until > stamp,
                    t.issued_at <= stamp,
                )
                .values(consumed_at=stamp)
            ).rowcount
            == 1
        )
