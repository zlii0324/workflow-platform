"""Versioned resource repository shared by the two SQLite stores.

The caller validates complete specifications, enforces access policy and owns the
transaction. The version directory contains immutable wire data for lossless
export. The database provides identities, searchable metadata and graph indices.
Python source is never imported or executed by this module.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from sqlalchemy import event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from shared.database import now as timestamp
from shared.database import uid as _id
from shared.protocol import canonical
from shared.protocol import digest as content_digest
from shared.protocol import path_key


def _json(value):
    return canonical(value).decode()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _pointer(key):
    return "/" + path_key(key)


def _category_code(value):
    """Trim only the index. Empty labels use the existing storage placeholder."""
    if not isinstance(value, str):
        raise ValueError("分类必须是文本")
    return value.strip() or "general"


def _publish(session, directory, manifest, script):
    """Publish one complete directory before commit, clean up on rollback.

    Never target a path from the wire. A generated local version ID names this
    directory. A process crash may leave an unreferenced directory, never a
    partially-written object referenced by a committed row.
    """
    directory.parent.mkdir(parents=True, exist_ok=True)
    temp = Path(tempfile.mkdtemp(prefix=".staging-", dir=directory.parent))
    try:
        files = {"manifest.json": _json(manifest).encode()}
        if script is not None:
            files["main.py"] = script
        for name, data in files.items():
            with (temp / name).open("xb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        temp.rename(directory)
    finally:
        shutil.rmtree(temp, ignore_errors=True)
    pending = session.info.setdefault("workflow_pending_files", {})
    if not session.info.get("workflow_files_monitored"):
        # Track transaction scopes so rolling back one savepoint never deletes
        # an earlier version published by the surrounding transaction.
        def on_commit(s):
            nested = s.get_nested_transaction()
            if nested:
                pending.setdefault(nested.parent, []).extend(pending.pop(nested, []))
            else:
                pending.clear()

        def on_end(s, transaction):
            for path in pending.pop(transaction, []):
                shutil.rmtree(path, ignore_errors=True)

        event.listen(session, "after_commit", on_commit)
        event.listen(session, "after_transaction_end", on_end)
        session.info["workflow_files_monitored"] = True
    tx = session.get_nested_transaction() or session.get_transaction()
    pending.setdefault(tx, []).append(directory)


class VersionStore:
    """Immutable version files and graph indices for a single database."""

    owner_column: str

    def __init__(self, session: Session, database):
        if session.get_bind() is not database.engine:
            raise ValueError("文件库和数据库会话不匹配")
        self.session = session
        self.root = database.root
        self.tables = database.tables

    def version_fields(self, created_at):
        return {}

    def _put(self, table, **values):
        row = self.tables["t_" + table](**values)
        self.session.add(row)
        return row

    def _query(self):
        r, v = self.tables["t_resource"], self.tables["t_resource_version"]
        return select(r, v).join(v, v.resource_id == r.id)

    def _pair(self, uuid, version):
        r, v = self.tables["t_resource"], self.tables["t_resource_version"]
        result = self.session.execute(
            self._query().where(r.resource_uuid == uuid, v.version_no == version)
        ).one_or_none()
        if result is None:
            raise KeyError(f"找不到资源 {uuid} @ {version}")
        return result

    def version_id(self, uuid: str, version: str) -> str:
        return self._pair(uuid, version)[1].id

    def list(self) -> list[dict]:
        """Metadata only. The service filters these rows by request identity."""
        v = self.tables["t_resource_version"]
        category = self.tables["t_category"]
        link, tag = self.tables["t_resource_tag"], self.tables["t_tag"]
        tags = {}
        for version_id, name in self.session.execute(
            select(link.version_id, tag.name)
            .join(tag, tag.id == link.tag_id)
            .order_by(tag.name)
        ):
            tags.setdefault(version_id, []).append(name)
        rows = self.session.execute(
            self._query()
            .join(category, category.id == v.category_id)
            .add_columns(category.code)
            .order_by(v.created_at.desc(), v.id)
        )
        return [
            dict(
                id=version.id,
                resource_id=res.id,
                uuid=res.resource_uuid,
                version=version.version_no,
                kind=res.resource_type,
                name=version.name,
                description=version.description,
                # Older workspaces may have stored the label with outer whitespace.
                category=_category_code(category_code),
                tags=tags.get(version.id, []),
                owner=getattr(res, self.owner_column),
                status=version.status,
                content_hash=version.content_hash,
                created_at=version.created_at,
            )
            for res, version, category_code in rows
        ]

    def load(self, uuid: str, version: str) -> dict:
        res, row = self._pair(uuid, version)
        record = (
            self.session.get(self.tables["t_script_file"], row.id)
            if res.resource_type == "step" else None
        )
        return self._read_spec(res, row, record)

    def _read_spec(self, res, row, record):
        """Verify the same immutable bytes for both individual and batched reads."""
        folder = self.root / row.id
        manifest = folder / "manifest.json"
        if (
            folder.resolve().parent != self.root
            or folder.is_symlink()
            or manifest.is_symlink()
        ):
            raise ValueError("无效的资源目录")
        try:
            spec = json.loads(manifest.read_bytes())
            if not isinstance(spec, dict) or "code" in spec:
                raise ValueError("无效的资源清单")
            if res.resource_type == "step":
                path = folder / "main.py"
                if (
                    not record
                    or record.storage_key != f"{row.id}/main.py"
                    or path.is_symlink()
                ):
                    raise ValueError("脚本索引异常")
                payload = path.read_bytes()
                if len(payload) != record.size_bytes or _sha(payload) != record.sha256:
                    raise ValueError("脚本完整性校验失败")
                spec["code"] = payload.decode()
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError("资源文件缺失或损坏") from exc
        if (spec.get("uuid"), spec.get("version"), spec.get("kind")) != (
            res.resource_uuid,
            row.version_no,
            res.resource_type,
        ) or content_digest(spec) != row.content_hash:
            raise ValueError("版本完整性校验失败")
        return spec

    def save(self, spec: dict, owner: str) -> str:
        """Append a version, returning its local ID. Roll back the caller's
        transaction on any exception. Identical owner retries are idempotent.
        """
        try:
            return self._save(spec, owner)
        except IntegrityError as exc:
            raise ValueError("该版本已存在或违反数据库约束") from exc

    def _save(self, spec, owner):
        now = timestamp()
        digest = content_digest(spec)
        kind = spec["kind"]
        if kind not in {"step", "workflow", "assistant"}:
            raise ValueError("未知资源类型")
        manifest = dict(spec)
        code = manifest.pop("code", None)
        if kind == "step":
            if not isinstance(code, str) or not code.strip():
                raise ValueError("缺少步骤代码")
        elif "code" in spec:
            raise ValueError("只有步骤可以保存代码")

        r, v = self.tables["t_resource"], self.tables["t_resource_version"]
        identity = self.session.scalar(select(r).where(r.resource_uuid == spec["uuid"]))
        if identity:
            if (
                getattr(identity, self.owner_column) != owner
                or identity.resource_type != kind
            ):
                raise ValueError("资源所有者或类型冲突")
            prev = self.session.scalar(
                select(v).where(
                    v.resource_id == identity.id, v.version_no == spec["version"]
                )
            )
            if prev:
                if prev.content_hash != digest:
                    raise ValueError("同版本内容不同，请提升版本号")
                self.load(
                    spec["uuid"], spec["version"]
                )  # detect missing or altered files
                return prev.id
        else:
            identity = self._put(
                "resource",
                id=_id(),
                resource_uuid=spec["uuid"],
                resource_type=kind,
                created_at=now,
                **{self.owner_column: owner},
            )

        category = _category_code(spec.get("category", ""))
        cat = self.tables["t_category"]
        category_row = self.session.scalar(select(cat).where(cat.code == category))
        if not category_row:
            category_row = self._put("category", id=_id(), code=category, name=category)
        self.session.flush()
        vid = _id()
        self._put(
            "resource_version",
            id=vid,
            resource_id=identity.id,
            version_no=spec["version"],
            spec_version=spec.get("spec_version", "1.0"),
            category_id=category_row.id,
            name=spec["name"],
            name_en=spec.get("name_en"),
            description=spec["description"],
            description_en=spec.get("description_en"),
            input_note=spec.get("input_note")
            or spec["input_schema"].get("description")
            or "输入参数按定义校验",
            output_note=spec.get("output_note")
            or spec["output_schema"].get("description")
            or "输出参数按定义校验",
            changelog=spec.get("changelog") or "保存版本",
            status="ready",
            content_hash=digest,
            created_at=now,
            updated_at=now,
            **self.version_fields(now),
        )
        self.session.flush()
        if not spec["scenarios"]:
            raise ValueError("至少需要一条使用场景")
        for position, text in enumerate(spec["scenarios"], 1):
            self._put(
                "resource_scenario",
                version_id=vid,
                position=position,
                scenario_text=text,
            )
        tag_table = self.tables["t_tag"]
        for name in dict.fromkeys(spec.get("tags", [])):
            tag = self.session.scalar(select(tag_table).where(tag_table.name == name))
            if not tag:
                tag = self._put("tag", id=_id(), name=name)
                self.session.flush()
            self._put("resource_tag", version_id=vid, tag_id=tag.id)

        for direction in ("input", "output"):
            self._parameters(vid, direction, spec[direction + "_schema"])
        self.session.flush()
        script = None
        if kind == "step":
            script = code.encode()
            self._step(vid, spec, script)
        else:
            self._graph(vid, spec)
        self.session.flush()
        _publish(self.session, self.root / vid, manifest, script)
        return vid

    def _parameters(self, vid, direction, schema, prefix=""):
        projected = {
            "title",
            "description",
            "type",
            "properties",
            "required",
            "default",
            "x-ui",
            "x-data-type",
            "x-sensitive",
            "x-unit",
            "x-sources",
        }
        for pos, (key, prop) in enumerate(schema.get("properties", {}).items()):
            path = prefix + _pointer(key)
            types = prop.get("type")
            types = types if isinstance(types, list) else [types]
            if len(set(types) - {"null"}) > 1:
                raise ValueError(f"不支持多种非空参数类型 {path}")
            typ = next((t for t in types if t != "null"), "null")
            rules = {k: value for k, value in prop.items() if k not in projected}
            pid = _id()
            self._put(
                "resource_parameter",
                id=pid,
                version_id=vid,
                direction=direction,
                field_path=path,
                title=prop.get("title") or key,
                description=prop["description"],
                data_type=typ,
                business_type=prop.get("x-data-type"),
                unit=prop.get("x-unit"),
                is_required=key in schema.get("required", []),
                is_nullable="null" in types,
                is_sensitive=prop.get("x-sensitive", False),
                default_json=_json(prop["default"]) if "default" in prop else None,
                rules_json=_json(rules) if rules else None,
                position=pos,
                ui_json=_json(prop["x-ui"]) if "x-ui" in prop else None,
            )
            if direction == "input":
                self.session.flush()
                allowed = prop.get(
                    "x-sources", ["constant", "upstream", "parent_input"]
                )
                for src in allowed:
                    source = {"input": "parent_input", "node": "upstream"}.get(src, src)
                    self._put("parameter_source", parameter_id=pid, source_kind=source)
            if typ == "object":
                self._parameters(vid, direction, prop, path)

    def _step(self, vid, spec, script):
        self._put(
            "step_version",
            version_id=vid,
            python_spec=spec.get("python_spec", ">=3.13,<3.14"),
            timeout_seconds=spec.get("timeout_seconds", 60),
            max_retries=spec.get("max_retries", 0),
            retry_interval_seconds=spec.get("retry_interval_seconds", 3),
            is_idempotent=spec.get("idempotent", False),
            is_confirmation_required=spec.get("confirm_required", False),
        )
        self.session.flush()
        self._put(
            "script_file",
            version_id=vid,
            storage_key=f"{vid}/main.py",
            sha256=_sha(script),
            size_bytes=len(script),
        )
        for capability in spec.get("capabilities", []):
            self._put("step_capability", version_id=vid, capability=capability)
        for dep in spec.get("dependencies", []):
            name = re.sub(r"[-_.]+", "-", dep["name"]).lower()
            self._put(
                "step_dependency",
                version_id=vid,
                package_name=name,
                package_version=dep["version"],
            )
        for platform in spec.get("platforms", ["windows", "macos"]):
            self._put("step_platform", version_id=vid, platform=platform)
        self.session.flush()
        for name, fields in (
            (
                "requirement",
                "platform requirement_kind requirement_key version_spec instruction",
            ),
            (
                "wheel",
                "platform cpu_arch python_abi package_name package_version is_direct wheel_name sha256",
            ),
        ):
            for item in spec.get(name + "s", []):
                values = {k: item.get(k) for k in fields.split()}
                self._put("step_" + name, version_id=vid, **values)

    def _graph(self, vid, spec):
        kind = spec["kind"]
        ids = {}
        for position, node in enumerate(spec["nodes"], 1):
            key = node["id"]
            child, version = self._pair(node["uuid"], node["version"])
            if (
                child.resource_type
                != {"workflow": "step", "assistant": "workflow"}[kind]
            ):
                raise ValueError("资源引用层级错误")
            if key in ids or key == "@output" or version.status != "ready":
                raise ValueError("重复或非法节点标识，或子版本不可用")
            ids[key] = version.id
            opts = {}
            if kind == "assistant":
                opts.update(
                    join_policy=node.get("join_policy", "all_success"),
                    failure_policy=node.get("failure_policy", "stop"),
                )
            self._put(
                kind + "_node",
                parent_id=vid,
                child_id=version.id,
                node_id=key,
                position=position,
                label=node.get("label"),
                canvas_x=node.get("x", 0),
                canvas_y=node.get("y", 0),
                is_confirmation_required=node.get("confirm_required", False),
                **opts,
            )
        self.session.flush()
        param = self.tables["t_resource_parameter"]
        params = self.session.scalars(
            select(param).where(param.version_id.in_({vid, *ids.values()}))
        )
        lookup = {(p.version_id, p.direction, p.field_path): p for p in params}

        def bind(target, key, ref):
            path = key if key.startswith("/") else _pointer(key)
            dst = (
                lookup[(vid, "output", path)]
                if target is None
                else lookup[(ids[target], "input", path)]
            )
            kind_in = ref["source"]
            src, node = None, None
            if kind_in == "node":
                node = ref["node"]
                src = lookup[(ids[node], "output", ref["path"])].id
                kind_in = "upstream"
            elif kind_in == "input":
                src = lookup[(vid, "input", ref["path"])].id
                kind_in = "parent_input"
            elif kind_in != "constant":
                raise ValueError("不支持该绑定来源")
            if dst.is_sensitive and kind_in == "constant":
                raise ValueError("敏感参数禁止绑定固定值")
            if target is not None and not self.session.get(
                self.tables["t_parameter_source"], (dst.id, kind_in)
            ):
                raise ValueError("来源不在目标参数的允许范围内")
            self._put(
                kind + "_mapping",
                parent_id=vid,
                target_scope=target or "@output",
                target_node=target,
                target_param=dst.id,
                source_kind=kind_in,
                source_node=node,
                source_param=src,
                constant_json=_json(ref["value"]) if kind_in == "constant" else None,
            )

        prev = None
        for node in spec["nodes"]:
            key = node["id"]
            parents = set(node.get("depends_on", []))
            if kind == "workflow" and prev is not None:
                parents.add(prev)
            for ref in node.get("bindings", {}).values():
                if ref["source"] == "node":
                    parents.add(ref["node"])
            for upstream in sorted(parents):
                self._put(
                    kind + "_edge", parent_id=vid, from_node=upstream, to_node=key
                )
            for field, ref in node.get("bindings", {}).items():
                bind(key, field, ref)
            prev = key
        for field, ref in spec.get("outputs", {}).items():
            bind(None, field, ref)
