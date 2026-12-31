"""Resources uploaded to the central service, owned by server user IDs."""

from sqlalchemy import and_, select, union
from sqlalchemy.orm import aliased

from shared.resources import VersionStore


class ServerResources(VersionStore):
    owner_column = "owner_id"

    def version_fields(self, created_at):
        return {"uploaded_at": created_at}

    def distribution_rows(self, root_id, user_id):
        """Fetch the indexed assistant → workflow → step closure in one query.

        The caller still traverses the signed-off specs and checks each use,
        including separate grants for repeated uses of the same version.
        """
        t = self.tables
        res = aliased(t["t_resource"], name="resource")
        version = aliased(t["t_resource_version"], name="version")
        assistant, workflow = t["t_assistant_node"], t["t_workflow_node"]
        owner, permission = t["t_user"], t["t_resource_permission"]
        review, policy = t["t_review"], t["t_execution_policy"]
        script = aliased(t["t_script_file"], name="script")
        workflows = select(assistant.child_id).where(assistant.parent_id == root_id)
        ids = union(
            select(version.id).where(version.id == root_id),
            workflows,
            select(workflow.child_id).where(
                (workflow.parent_id == root_id) | workflow.parent_id.in_(workflows)
            ),
        )
        query = (
            select(
                res, version, script, owner.user_uuid, owner.display_name,
                policy.offline_seconds, review.status, review.reviewed_hash,
                permission.user_id.label("shared_with"),
            )
            .select_from(version)
            .join(res, res.id == version.resource_id)
            .join(owner, owner.id == res.owner_id)
            .outerjoin(script, script.version_id == version.id)
            .outerjoin(policy, policy.version_id == version.id)
            .outerjoin(review, review.version_id == version.id)
            .outerjoin(permission, and_(
                permission.resource_id == res.id,
                permission.user_id == user_id,
                permission.permission_id == "execute",
            ))
            .where(version.id.in_(ids))
            .order_by(review.round_no.desc())
        )
        rows = {}
        for row in self.session.execute(query):
            # Only the newest review is authoritative.
            rows.setdefault((row.resource.resource_uuid, row.version.version_no), row)
        return rows

    def distribution_spec(self, row):
        return self._read_spec(row.resource, row.version, row.script)
