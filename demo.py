"""Exercise the complete HTTP path in temporary directories using only bundled fixtures."""

import logging
import os
import secrets
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch

from werkzeug.serving import make_server

from client.demos.title import examples
from client.engine.cli import Local
from client.engine.sync import Remote
from server.app import create_app
from shared.protocol import key


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def demo(root):
    password = secrets.token_urlsafe(28)
    other = secrets.token_urlsafe(28)
    with patch.dict(
        os.environ,
        WF_ENV="dev",
        WF_ADMIN="admin",
        WF_SECRET=secrets.token_hex(32),
        PYTHON_DOTENV_DISABLED="1",
    ):
        api = create_app(root / "server", password)
    pub = api.signing_key.public_key().public_bytes_raw().hex()
    source = Local(root / "author")
    dest = Local(root / "member")
    items = examples()
    source.action({"action": "seed"})
    check(len(source.db.tables) == 29 and len(api.db.tables) == 43, "迁移未完成")
    print("1/5  三个独立数据目录，客户端各 29 张表，服务端 43 张表")
    http = make_server("127.0.0.1", 0, api, threaded=True)
    url = f"http://127.0.0.1:{http.server_port}"
    thread = Thread(target=http.serve_forever, daemon=True)
    thread.start()
    try:
        admin = Remote(url, pub).login("admin", password)
        account = admin.call(
            "users", dict(login="reader", password=other, display_name="演示用户")
        )
        member = Remote(url, pub).login("reader", other)
        ids = admin.upload(source, *key(items[-1]), selected=[key(r) for r in items])
        check(len(ids) == 4 and not member.call("resources")["items"], "未审核资源泄露")
        print("2/5  作者主动上传 4 个版本，审核前普通用户看不到资源")
        for vid in ids:
            admin.call(f"resources/{vid}/review", dict(approved=True, high_risk=False))
        base = f"resources/{ids[-1]}/"
        admin.call(base + "share", {"user_id": account["id"]})
        for path in ["/normalize", "/normalize/trim", "/normalize/upper"]:
            admin.call(base + "delegate", {"path": path})
        (entry,) = member.call("resources")["items"]
        check(len(member.download(dest, entry)) == 4, "下载包缺失")
        check(not (dest.db.home / "logs").exists(), "不应在下载阶段执行")
        print("3/5  仅共享助手，下载包已验签并写入成员本地，未启动脚本")
        inputs = {"text": "   hello     远端开发版   "}
        result = member.run(dest, entry, inputs, confirmed=True)
        check(result == {"result": "HELLO 远端开发版"}, "在线结果错误")
        print("4/5  在线获取许可，成员本地执行成功 →", result["result"])
    finally:
        http.shutdown()
        thread.join()
        http.server_close()
        api.db.engine.dispose()
        source.db.engine.dispose()
        dest.db.engine.dispose()
    fresh = Local(root / "member")
    try:
        offline = Remote(url, pub, account=account["uuid"])
        check(
            offline.run(fresh, entry, inputs, confirmed=True, offline=True) == result,
            "离线运行结果错误",
        )
        check(len(list((fresh.db.home / "logs").glob("*.jsonl"))) == 2, "日志缺失")
        print("5/5  服务已关闭，重开成员数据库，离线复跑成功，保留两份本机快照")
    finally:
        fresh.db.engine.dispose()


if __name__ == "__main__":
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    with TemporaryDirectory(prefix="workflow-demo-") as temp:
        demo(Path(temp))
    print("通过。已清理演示数据库和临时密钥。")
