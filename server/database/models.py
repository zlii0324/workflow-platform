"""Service database and upgrades. Never open the desktop library here."""

from server.repository.resources import ServerResources
from shared.database import Database


class ServerDatabase(Database):
    side = "server"
    backend = "sqlite"

    def resources(self, session):
        return ServerResources(session, self)

    @staticmethod
    def upgrade(db, migrations):
        # Upgrade existing v1.2 stores without rebuilding foreign-key links.
        if not db.execute(
            "SELECT 1 FROM pragma_table_info('t_user') WHERE name='deleted_at'"
        ).fetchone():
            db.execute((migrations / "server_v12_accounts.sql").read_text("utf-8"))
