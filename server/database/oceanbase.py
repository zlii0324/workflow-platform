"""Choose one service database at startup. Never replay a transaction on fallback."""

import logging
import os
from contextlib import contextmanager

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError, DBAPIError, SQLAlchemyError
from sqlalchemy.orm import Session

from server.database import oceanbase_schema
from server.database.models import ServerDatabase
from shared.database import map_tables

LOG = logging.getLogger(__name__)


def database_url(env):
    raw = env.get("WF_DATABASE_URL", "").strip()
    user, pwd = env.get("WF_OB_USER", ""), env.get("WF_OB_PASSWORD", "")
    if raw:
        if user or pwd:
            raise ValueError("请仅配置 WF_DATABASE_URL 或 WF_OB_USER / WF_OB_PASSWORD")
        try:
            url = make_url(raw)
        except (ArgumentError, ValueError):
            raise ValueError("请检查 WF_DATABASE_URL 格式") from None
        if url.drivername not in ("mysql", "mysql+pymysql") or set(url.query) - {
            "charset"
        }:
            raise ValueError("WF_DATABASE_URL 只支持 MySQL 模式，连接参数请分开配置")
        url = url.set(drivername="mysql+pymysql")
    else:
        if not user and not pwd:
            return None
        url = URL.create(
            "mysql+pymysql",
            username=user,
            password=pwd,
            host=env.get("WF_OB_HOST", "nd-test-dbcloud.catlbattery.com"),
            port=int(env.get("WF_OB_PORT", "2883")),
            database=env.get("WF_OB_DATABASE", "digital_divide"),
        )
    if not (url.username and url.password and url.host and url.database):
        raise ValueError("请完整配置 OceanBase 地址、数据库、账号和密码")
    port = 2883 if url.port is None else url.port
    if not 1 <= port <= 65535:
        raise ValueError("OceanBase 端口应为 1–65535")
    return url.set(port=port, query={"charset": "utf8mb4"})


def _engine(url, env):
    args = dict(
        connect_timeout=5,
        read_timeout=30,
        write_timeout=30,
        sql_mode="STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION",
    )
    if env.get("WF_OB_CA"):
        args.update(
            ssl_ca=env["WF_OB_CA"], ssl_verify_cert=True, ssl_verify_identity=True
        )
    return create_engine(
        url,
        connect_args=args,
        pool_pre_ping=True,
        pool_recycle=900,
        pool_timeout=20,
        hide_parameters=True,
    )


def db_error_code(error):
    """Do not log the DSN, user, parameters, or a driver exception containing them."""
    args = getattr(getattr(error, "orig", None), "args", ())
    return args[0] if args and isinstance(args[0], int) else type(error).__name__


class OceanBaseDatabase(ServerDatabase):
    backend = "oceanbase"

    def __init__(self, home, engine):
        self.engine = engine
        with self.prepare_home(home):
            # There may be no server.db on this host. Retain the same client/server
            # exclusion guarantee, even across a subsequent process restart.
            marker = self.home / ".workflow-server"
            if marker.is_symlink() or marker.is_junction():
                raise ValueError("服务端标记文件不能是软链接或目录联接")
            marker.touch(mode=0o600, exist_ok=True)
            self.schema = oceanbase_schema.initialize(engine)
            self.tables = map_tables(self.schema)

    @contextmanager
    def session(self, write=False):
        with Session(self.engine, expire_on_commit=False) as session, session.begin():
            if write:
                session.execute(
                    text("SELECT id FROM wf_schema WHERE id=1 FOR UPDATE")
                ).scalar_one()
            yield session


def open_database(home, env=None, *, standalone=False):
    env = os.environ if env is None else env
    mode = "sqlite" if standalone else env.get("WF_DB_BACKEND", "auto").strip().lower()
    if mode == "sqlite":
        return ServerDatabase(home)
    if mode not in ("auto", "oceanbase"):
        raise ValueError("WF_DB_BACKEND 可选 auto、oceanbase、sqlite")
    url = database_url(env)
    if url is None:
        if mode == "oceanbase" or env.get("WF_ENV", "dev") != "dev":
            raise RuntimeError(
                "请配置 OceanBase 凭据，使用本地库请显式指定 WF_DB_BACKEND=sqlite"
            )
        return ServerDatabase(home)

    engine = None
    try:
        engine = _engine(url, env)
        with engine.connect() as connection:
            connection.exec_driver_sql("SELECT 1").scalar_one()
    except (DBAPIError, OSError, ModuleNotFoundError) as exc:
        if engine is not None:
            engine.dispose()
        message = f"OceanBase 启动连接失败（{db_error_code(exc)}）"
        if mode == "oceanbase":
            raise RuntimeError(message) from None
        LOG.warning("%s，已回退本地 SQLite。两库独立，请在恢复前核对数据。", message)
        return ServerDatabase(home)

    # A reachable but incompatible or partially migrated database is not an outage.
    # Exposing different accounts in that case could silently fork the data.
    try:
        return OceanBaseDatabase(home, engine)
    except SQLAlchemyError as exc:
        engine.dispose()
        raise RuntimeError(
            f"OceanBase 建表或迁移失败（{db_error_code(exc)}），请检查权限和表结构"
        ) from None
    except BaseException:
        engine.dispose()
        raise
