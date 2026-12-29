"""One-way, offline migration from a local server.db into empty OceanBase tables."""

import argparse
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from dotenv import load_dotenv
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from server.database.oceanbase import db_error_code, open_database


def migrate(db):
    """Preserve version IDs and file paths. Never replace existing remote rows."""
    if db.backend != "oceanbase" or not db.file.is_file() or db.file.is_symlink():
        raise ValueError("需要 OceanBase 目标库以及本机 WF_SERVER_HOME/server.db")
    if not (db.home / "signing.key").is_file():
        raise ValueError("缺少服务端 signing.key，请恢复完整服务目录")
    counts = {}
    with closing(sqlite3.connect(db.file.as_uri() + "?mode=ro", uri=True)) as source:
        source.execute("BEGIN")
        names = {
            row[0]
            for row in source.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        if names != set(db.schema.tables):
            raise ValueError("请先在本机升级至 v1.2 服务端库")
        if (
            source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
            or source.execute("PRAGMA foreign_key_check").fetchone()
        ):
            raise ValueError("SQLite 完整性检查未通过")
        source.row_factory = sqlite3.Row
        with db.session(write=True) as session:
            for table in db.schema.sorted_tables:
                name = table.name
                if session.scalar(select(1).select_from(table).limit(1)):
                    raise ValueError(f"目标表 {name} 已有数据，拒绝合并或覆盖")
                sql = f'SELECT * FROM "{name}"'
                if name == "t_department":
                    sql += " ORDER BY parent_id IS NOT NULL"
                cursor = source.execute(sql)
                fields = {column[0] for column in cursor.description}
                expected = {
                    column.name for column in table.columns if column.computed is None
                }
                if fields != expected:
                    raise ValueError(
                        f"源表 {name} 缺少字段或版本不符，请先升级本机数据库"
                    )
                counts[name] = 0
                while batch := cursor.fetchmany(200):
                    session.execute(table.insert(), [dict(row) for row in batch])
                    counts[name] += len(batch)
                if (
                    session.scalar(select(func.count()).select_from(table))
                    != counts[name]
                ):
                    raise ValueError(f"目标表 {name} 行数校验失败")
            resources = db.resources(session)
            for row in source.execute(
                "SELECT r.resource_uuid,v.version_no FROM t_resource r "
                "JOIN t_resource_version v ON v.resource_id=r.id"
            ):
                resources.load(*row)
    return counts


def main():
    parser = argparse.ArgumentParser(
        description="停服后将现有 SQLite 数据导入空 OceanBase 业务表"
    )
    parser.add_argument(
        "--copy-to-empty",
        action="store_true",
        required=True,
        help="已停止服务并完成备份，确认复制数据",
    )
    parser.parse_args()
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
    home = Path(os.getenv("WF_SERVER_HOME", "var/server")).expanduser()
    if not (home / "server.db").is_file():
        parser.error("WF_SERVER_HOME 中没有旧 server.db")
    db = open_database(home, dict(os.environ, WF_DB_BACKEND="oceanbase"))
    try:
        counts = migrate(db)
        print(f"已迁移并核对 {len(counts)} 个业务表、{sum(counts.values())} 行")
    except SQLAlchemyError as exc:
        raise RuntimeError(
            f"迁移未完成（{db_error_code(exc)}），请核对目标库后再试"
        ) from None
    finally:
        db.engine.dispose()


if __name__ == "__main__":
    main()
