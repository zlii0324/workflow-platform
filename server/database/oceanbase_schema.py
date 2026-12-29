"""MySQL tenant DDL derived from the canonical server migration, never user data."""

from pathlib import Path

from sqlalchemy import (
    Column,
    Computed,
    Index,
    Integer,
    MetaData,
    REAL,
    String,
    Text,
    create_engine,
    inspect,
)
from sqlalchemy.dialects.mysql import DOUBLE, LONGTEXT

MIGRATIONS = Path(__file__).resolve().parents[1] / "migration"

# MySQL cannot key arbitrary TEXT. Keep composite utf8mb4 keys below 3072 bytes.
# Each node ID and each foreign key referring to it must use the same definition.
_LENGTHS = {
    "node_id": 192,
    "from_node": 192,
    "to_node": 192,
    "target_node": 192,
    "source_node": 192,
    "target_scope": 192,
    "target_param": 64,
    "source_param": 64,
    "valid_until": 32,
    "direction": 16,
    "field_path": 640,
    "node_path": 640,
    "target_key": 448,
    "base_url": 512,
    "source_key": 512,
    "sha256": 64,
    "platform": 32,
    "cpu_arch": 32,
    "python_abi": 32,
    "requirement_kind": 32,
    "requirement_key": 384,
    "package_name": 256,
    "password_hash": 512,
    "login_name": 64,
    "employee_no": 64,
    "code": 256,
}


def metadata():
    schema = MetaData()
    source = create_engine("sqlite://")
    try:
        with source.connect() as c:
            c.connection.driver_connection.executescript(
                (MIGRATIONS / "server.sql").read_text("utf-8")
            )
            schema.reflect(bind=c)
    finally:
        source.dispose()
    for table in schema.tables.values():
        table.dialect_kwargs.update(
            mysql_charset="utf8mb4", mysql_collate="utf8mb4_bin"
        )
        keys = {col for index in table.indexes for col in index.columns}
        for constraint in table.constraints:
            keys.update(constraint.columns)
        for column in table.columns:
            if isinstance(column.type, REAL):
                column.type = DOUBLE(asdecimal=False)
            elif isinstance(column.type, Text):
                name = column.name
                size = _LENGTHS.get(name)
                if size is None:
                    if name == "id" or name.endswith(("_id", "_uuid", "_by", "_hash")):
                        size = 64
                    elif name.endswith("_at"):
                        size = 32
                    elif column in keys:
                        size = 192
                column.type = String(size) if size else LONGTEXT()

    # SQLite's unique partial index must allow any number of revoked grants.
    grants = schema.tables["t_dependency_grant"]
    original = next(i for i in grants.indexes if i.name == "ux_grant_active")
    grants.indexes.remove(original)
    grants.append_column(
        Column(
            "active_grant",
            Integer,
            Computed(
                "CASE WHEN revoked_at IS NULL THEN 1 ELSE NULL END", persisted=True
            ),
        )
    )
    Index(
        "ux_grant_active",
        grants.c.root_version_id,
        grants.c.node_path,
        grants.c.active_grant,
        unique=True,
    )
    return schema


def initialize(engine):
    schema = metadata()
    with engine.begin() as connection:
        inspector = inspect(connection)
        present = set(inspector.get_table_names())
        overlap = present.intersection(schema.tables)
        if not overlap and "wf_schema" not in present:
            schema.create_all(connection, checkfirst=False)
            # SQL services rely on SQLite's serialized writes for actions such as
            # revocation and review. Use a single lock row across server processes.
            connection.exec_driver_sql(
                "CREATE TABLE wf_schema (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)"
            )
            connection.exec_driver_sql(
                "INSERT INTO wf_schema (id, revision) VALUES (1, 12)"
            )
        elif overlap != set(schema.tables) or "wf_schema" not in present:
            raise RuntimeError("OceanBase 表结构不完整或同名表冲突，请备份并核对迁移")
        else:
            if (
                connection.exec_driver_sql(
                    "SELECT revision FROM wf_schema WHERE id=1"
                ).scalar()
                != 12
            ):
                raise RuntimeError("OceanBase 数据库版本不匹配，请备份并迁移")
            upgrade_accounts = False
            for name, table in schema.tables.items():
                fields = {row["name"] for row in inspector.get_columns(name)}
                expected = set(table.c.keys())
                if name == "t_user" and fields == expected - {"deleted_at"}:
                    upgrade_accounts = True
                elif fields != expected:
                    raise RuntimeError(f"OceanBase 表 {name} 字段不匹配，请备份并迁移")
                pk = inspector.get_pk_constraint(name)["constrained_columns"]
                if pk != list(table.primary_key.columns.keys()):
                    raise RuntimeError(f"OceanBase 表 {name} 主键不匹配，请备份并迁移")
            if upgrade_accounts:
                connection.exec_driver_sql(
                    (MIGRATIONS / "oceanbase_v12_accounts.sql").read_text("utf-8")
                )
    return schema
