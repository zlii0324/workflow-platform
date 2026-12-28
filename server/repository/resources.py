"""Resources uploaded to the central service, owned by server user IDs."""

from shared.resources import VersionStore


class ServerResources(VersionStore):
    owner_column = "owner_id"

    def version_fields(self, created_at):
        return {"uploaded_at": created_at}
