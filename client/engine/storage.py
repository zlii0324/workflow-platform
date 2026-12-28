"""Per-account client library. The server never opens these files."""

from shared.database import Database
from shared.resources import VersionStore


class LocalResources(VersionStore):
    owner_column = "owner_uuid"


class ClientDatabase(Database):
    side = "client"

    def resources(self, session):
        return LocalResources(session, self)
