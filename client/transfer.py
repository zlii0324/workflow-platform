"""Manual exchange with an approved server. No login token is persisted."""

import argparse
import getpass
import json
import os
from pathlib import Path
from uuid import UUID

from client.cli import Local
from client.exchange import check, upload
from client.sync import Remote
from server.repository.resources import Resources
from shared.protocol import ensure, key, walk


def yes(question):
    return input(question + " [y/N] ").strip().lower() == "y"


def show(obj):
    print(f"{obj['kind']:10} {obj['uuid']}@{obj['version']}  {obj['name']!r}")


def confirm_step(obj):
    show(obj)
    return yes("确认执行当前关键步骤？")


def ref(raw):
    uuid, version = raw.split("@", 1)
    ensure(str(UUID(uuid)) == uuid and version, "需要 UUID@版本号")
    return uuid, version


def main():
    parser = argparse.ArgumentParser(description="显式上传、下载和使用已导入资源")
    subs = parser.add_subparsers(dest="op", required=True)
    subs.add_parser("list", help="列出该账号可见的远端资源")
    for op in ("upload", "download", "run", "offline", "delegate", "share"):
        sub = subs.add_parser(op)
        sub.add_argument("ref", metavar="UUID@VERSION")
        if op in ("run", "offline"):
            sub.add_argument("inputs", help="本地 JSON 参数文件")
        if op == "delegate":
            sub.add_argument("path", help="根版本下的依赖实例路径")
        if op == "share":
            sub.add_argument("user_id", help="被授权人的服务器用户 ID")
        if op in ("share", "delegate"):
            sub.add_argument("--revoke", action="store_true")
    args = parser.parse_args()
    pub = os.environ["WF_PUBLIC_KEY"]
    ensure(len(bytes.fromhex(pub)) == 32, "请配置可信服务端公钥")
    conn = Remote(os.getenv("WF_URL", "http://127.0.0.1:8001"), pub)
    app = Local(os.getenv("WF_CLIENT_HOME", str(Path.home() / ".workflow-local")))
    if args.op == "offline":
        conn.account = str(UUID(os.environ["WF_ACCOUNT_UUID"]))
    else:
        conn.login(os.getenv("WF_LOGIN", "admin"), getpass.getpass("服务端密码: "))
        print("当前账号 UUID", conn.account)
    if args.op == "list":
        for entry in conn.call("resources")["items"]:
            show(entry)
            print("  ", entry["review"], entry["status"])
        return
    uuid, version = ref(args.ref)
    if args.op == "upload":
        rows = check(conn, app, uuid, version)
        selected = []
        print("已有相同版本将复用。请检查缺失项的源码、路径和固定参数。")
        for row in rows:
            show(row)
            print("  ", row["status"])
            ensure(row["status"] in ("missing", "reuse"), "冲突或无权引用的版本")
            if row["status"] == "missing":
                print(json.dumps(row["spec"], ensure_ascii=False, indent=2))
                ensure(yes("允许上传此版本？"), "已取消，本次没有上传")
                selected.append({k: row[k] for k in ("uuid", "version", "hash")})
        result = upload(conn, app, uuid, version, selected)
        print("已上传", result["uploaded"], "复用", result["reused"])
        return
    if args.op == "offline":
        entry = dict(uuid=uuid, version=version)
    else:
        entries = conn.call("resources")["items"]
        entry = next((v for v in entries if key(v) == (uuid, version)), None)
        if not entry or entry["status"] != "ready":
            conn.invalidate(app, dict(uuid=uuid, version=version))
            raise ValueError("服务器没有可见且可用的目标版本")
    if args.op == "download":
        show(entry)
        ensure(yes("确认下载此版本和所需依赖到本机？"), "已取消")
        print("本次已导入版本数", len(conn.download(app, entry)))
        return
    if args.op in ("share", "delegate"):
        body = (
            {"path": args.path} if args.op == "delegate" else {"user_id": args.user_id}
        )
        ensure(
            yes(("撤销" if args.revoke else "授予") + f"权限 {args.ref} {body!r}？"),
            "已取消",
        )
        conn.call(f"resources/{entry['id']}/{args.op}", dict(body, revoke=args.revoke))
        print("已提交权限变更")
        return
    with app.db.session() as s:
        repo = Resources(s, app.db.root, False)
        seen = set()
        for path, spec in walk(repo.load(uuid, version), repo.load):
            if key(spec) in seen:
                continue
            seen.add(key(spec))
            show(spec)
            if spec["kind"] == "step":
                print(
                    "请检查源码", app.db.root / repo.version_id(*key(spec)) / "main.py"
                )
    inputs = json.loads(Path(args.inputs).read_bytes())
    ensure(yes("已审阅并信任全部脚本，允许以当前用户权限在本机运行？"), "已取消")
    output = conn.run(
        app,
        entry,
        inputs,
        confirmed=True,
        offline=args.op == "offline",
        confirm=confirm_step,
    )
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (
        ValueError,
        KeyError,
        RuntimeError,
        OSError,
        EOFError,
        KeyboardInterrupt,
    ) as e:
        raise SystemExit("操作未完成 " + str(e)[:400]) from None
