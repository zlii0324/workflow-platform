"""Per-account client library. The server never opens these files."""

from shared.database import Database
from shared.resources import VersionStore


class LocalResources(VersionStore):
    owner_column = "owner_uuid"


class ClientDatabase(Database):
    side = "client"

    @staticmethod
    def upgrade(db, migrations):
        columns = {row[1] for row in db.execute("PRAGMA table_info(t_local_origin)")}
        if "publisher_name" not in columns:
            db.execute((migrations / "client_v12_publisher.sql").read_text("utf-8"))

    def resources(self, session):
        return LocalResources(session, self)
