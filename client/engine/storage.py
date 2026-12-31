"""Per-account client library. The server never opens these files."""

from sqlalchemy import select

from client.engine.latest import latest_rows
from shared.database import Database
from shared.resources import VersionStore


class LocalResources(VersionStore):
    owner_column = "owner_uuid"

    def catalog(self):
        Origin = self.tables["t_local_origin"]
        # Fetch provenance and current visibility together. Never expose
        # imported dependency-only versions as stand-alone resources.
        state = self.tables["t_remote_state"]
        allowed = select(state.version_id).where(
            state.can_execute == 1, state.remote_status == "ready"
        )
        origins = dict(self.session.execute(
            select(Origin.version_id, Origin.origin_kind).where(
                Origin.origin_kind.in_(["local", "generated"])
                | Origin.version_id.in_(allowed)
            )
        ).all())
        return latest_rows([
            dict(r, origin=origins[r["id"]])
            for r in self.list() if r["id"] in origins
        ])


class ClientDatabase(Database):
    side = "client"

    @staticmethod
    def upgrade(db, migrations):
        columns = {row[1] for row in db.execute("PRAGMA table_info(t_local_origin)")}
        if "publisher_name" not in columns:
            db.execute((migrations / "client_v12_publisher.sql").read_text("utf-8"))
        columns = {row[1] for row in db.execute("PRAGMA table_info(t_category)")}
        if "is_explicit" not in columns:
            db.execute((migrations / "client_v12_categories.sql").read_text("utf-8"))

    def resources(self, session):
        return LocalResources(session, self)
