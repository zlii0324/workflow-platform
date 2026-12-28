"""SQL migrations are the only schema authority. Map every table, including link tables."""

import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

from sqlalchemy import MetaData, create_engine, event
from sqlalchemy.engine import URL
from sqlalchemy.orm import Session, registry

_LOCK = threading.Lock()


def now(seconds=0):
    return (
        (datetime.now(timezone.utc) + timedelta(seconds=seconds))
        .isoformat(timespec="microseconds")
        .replace("+00:00", "Z")
    )


def uid():
    return str(uuid.uuid4())


@lru_cache(maxsize=16)
def _map(bind):
    m = MetaData()
    m.reflect(bind=bind)
    reg = registry(metadata=m)
    result = {}
    for table in m.tables.values():
        cls = type(table.name, (), {})
        reg.map_imperatively(cls, table)
        result[table.name] = cls
    return result


def models(session):
    with _LOCK:
        return _map(session.get_bind())


def initialize(path, side):
    if side not in ("client", "server"):
        raise ValueError("unknown side")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    migrations = Path(__file__).resolve().parents[2] / side / "migration"
    sql = (migrations / f"{side}.sql").read_text("utf-8")
    db = sqlite3.connect(path, timeout=20, isolation_level=None)
    try:
        db.execute("pragma foreign_keys=on")
        db.execute("pragma journal_mode=WAL")
        db.execute("begin immediate")
        names = {
            r[0]
            for r in db.execute(
                "select name from sqlite_master where type='table' and name not like 'sqlite_%'"
            )
        }
        if not names:
            # Execute each migration statement inside the same lock, including first startup.
            buf = ""
            for line in sql.splitlines():
                if not line.strip() or line.startswith("--"):
                    continue
                buf += line + "\n"
                if sqlite3.complete_statement(buf):
                    if (
                        not buf.strip()
                        .lower()
                        .startswith(("pragma", "begin", "commit"))
                    ):
                        db.execute(buf)
                    buf = ""
            if buf.strip():
                raise RuntimeError("Incomplete schema")
            db.execute("pragma user_version=12")
        else:
            expected = {
                line.split()[2]
                for line in sql.splitlines()
                if line.startswith("CREATE TABLE")
            }
            if names != expected:
                raise RuntimeError(
                    f"{side}: 数据库与 v1.2 不匹配，请先备份并迁移，拒绝覆盖"
                )
            if (
                side == "server"
                and not db.execute(
                    "SELECT 1 FROM pragma_table_info('t_user') WHERE name='deleted_at'"
                ).fetchone()
            ):
                # Upgrade existing v1.2 stores without rebuilding foreign-key links.
                db.execute((migrations / "server_v12_accounts.sql").read_text("utf-8"))
        db.commit()
    finally:
        db.close()


class Database:
    def __init__(self, home, side):
        self.home = Path(home).resolve()
        self.root = self.home / "steps"
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.file = self.home / (side + ".db")
        initialize(self.file, side)
        self.engine = create_engine(
            URL.create("sqlite", database=str(self.file)),
            connect_args={"timeout": 20, "check_same_thread": False},
        )

        @event.listens_for(self.engine, "connect")
        def onconnect(c, _):
            c.execute("pragma foreign_keys=on")
            c.execute("pragma busy_timeout=20000")

        with Session(self.engine) as s:
            self.tables = models(s)

    @contextmanager
    def session(self, write=False):
        with Session(self.engine, expire_on_commit=False) as s:
            try:
                s.connection().exec_driver_sql("BEGIN IMMEDIATE" if write else "BEGIN")
                yield s
                s.commit()
            except BaseException:
                s.rollback()
                raise
