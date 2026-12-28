"""Create clean inspection copies or check existing databases read-only."""

import argparse
import sqlite3
from pathlib import Path

from shared.database import initialize


def verify(path, side):
    count = {"client": 29, "server": 43}[side]
    with sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) as c:
        names = c.execute(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        ).fetchall()
        if len(names) != count:
            raise ValueError("表数量异常")
        if c.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("数据库损坏")
        if c.execute("PRAGMA foreign_key_check").fetchall():
            raise ValueError("存在孤立外键")
        for (name,) in names:
            if not c.execute(
                "SELECT 1 FROM pragma_table_info(?) WHERE pk > 0", (name,)
            ).fetchone():
                raise ValueError("表缺少主键 " + name)
    c.close()
    print(path, count, "张表，主键、外键和完整性检查通过")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="检查 SQLite 本地库和服务端库")
    p.add_argument("path", type=Path, help="含 client.db 与 server.db 的目录")
    p.add_argument("--create", action="store_true", help="仅允许在无同名文件时建空库")
    p.add_argument("--side", choices=("client", "server"), help="仅检查指定一端")
    args = p.parse_args()
    for side in ([args.side] if args.side else ("client", "server")):
        dbfile = args.path / (side + ".db")
        if args.create:
            if dbfile.exists():
                raise FileExistsError("拒绝覆盖 " + str(dbfile))
            initialize(dbfile, side)
            db = sqlite3.connect(dbfile)
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            db.execute("PRAGMA journal_mode=DELETE")
            db.close()
        verify(dbfile, side)
