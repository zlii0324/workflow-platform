"""SQL migrations are the only schema authority. Map every table, including link tables."""

import sqlite3
import threading
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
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


def _map(bind):
    m = MetaData()
    m.reflect(bind=bind)
    return map_tables(m)


def map_tables(m):
    reg = registry(metadata=m)
    result = {}
    for table in m.tables.values():
        cls = type(table.name, (), {})
        reg.map_imperatively(cls, table)
        result[table.name] = cls
    return result


def initialize(path, side, upgrade=None):
    if side not in ("client", "server"):
        raise ValueError("unknown side")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    migrations = Path(__file__).resolve().parents[1] / side / "migration"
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
            if upgrade is not None:
                upgrade(db, migrations)
        db.commit()
    finally:
        db.close()


class Database:
    """A data directory belongs to one application and one schema."""

    side: str
    upgrade = None

    @contextmanager
    def prepare_home(self, home):
        self.home = Path(home).expanduser().resolve()
        self.root = self.home / "steps"
        self.file = self.home / (self.side + ".db")
        guard = self.home / ".workflow-init.lock"
        if any(
            p.is_symlink() or p.is_junction() for p in (self.root, self.file, guard)
        ):
            raise ValueError("文件库与数据库不得使用软链接或目录联接")
        other = self.home / ("server.db" if self.side == "client" else "client.db")

        def check_home():
            if other.exists() or (
                self.side == "client" and (self.home / ".workflow-server").exists()
            ):
                raise ValueError("客户端和服务端必须使用不同的数据目录")

        check_home()  # Leave an incompatible legacy directory untouched.
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Both processes must lock the same file before either SQLite database
        # can be created. Closing the connection releases the lock even on error.
        with closing(sqlite3.connect(guard, timeout=20, isolation_level=None)) as lock:
            lock.execute("BEGIN IMMEDIATE")
            check_home()
            yield
            self.root.mkdir(mode=0o700, exist_ok=True)

    def __init__(self, home):
        with self.prepare_home(home):
            initialize(self.file, self.side, self.upgrade)
        self.engine = create_engine(
            URL.create("sqlite", database=str(self.file)),
            connect_args={"timeout": 20, "check_same_thread": False},
        )

        @event.listens_for(self.engine, "connect")
        def onconnect(c, _):
            c.execute("pragma foreign_keys=on")
            c.execute("pragma busy_timeout=20000")

        with _LOCK:
            self.tables = _map(self.engine)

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
