#!/bin/zsh
# 双击启动本机服务和桌面端。终端自检：./start-local.command --check
set -eu
cd "${0:A:h}"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
python="$PWD/server/.venv/bin/python"
[[ -x "$python" ]] || python="$PWD/.venv/bin/python"
if [[ ! -x "$python" ]]; then
  echo "缺少 Python 环境，请按 server/README.md 准备 server/.venv 或项目 .venv。" >&2
  exit 1
fi

# Keep server credentials out of shell arguments, the build and Electron.
exec "$python" -E -s -B -X utf8 - "$@" <<'PY'
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
from contextlib import ExitStack
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

if sys.argv[1:] not in ([], ["--check"]):
    sys.exit("用法：./start-local.command [--check]")
check = bool(sys.argv[1:])
root = Path.cwd()
client = root / "client"
if check:
    for key in list(os.environ):
        if key.startswith("WF_"):
            del os.environ[key]
    os.environ["PYTHON_DOTENV_DISABLED"] = "1"
try:
    from dotenv import dotenv_values
    from waitress import create_server, wasyncore
    from server.app import create_app
except ImportError as exc:
    sys.exit(f"缺少服务端依赖 {exc.name}，请按 server/README.md 从内网源安装。")

# The old workspace stored server settings in .env. Never source it as shell
# code, merge it with server/.env, or pass either file to the desktop.
server_keys = {
    "WF_ENV", "WF_HOST", "WF_PORT", "WF_THREADS", "WF_SERVER_HOME", "WF_ADMIN_ENVIRONMENTS",
    "WF_ADMIN", "WF_ADMIN_PASSWORD", "WF_SECRET", "WF_TICKET_TTL", "WF_PACKAGE_TTL",
    "WF_DB_BACKEND", "WF_DATABASE_URL", "WF_OB_HOST", "WF_OB_PORT", "WF_OB_DATABASE",
    "WF_OB_USER", "WF_OB_PASSWORD", "WF_OB_CA",
}
desktop = {k:v for k,v in os.environ.items() if k not in server_keys}
desktop["npm_config_offline"] = "true"
settings = Path(desktop.get("WF_CONFIG") or client / ".env").expanduser().absolute()
if not check and settings.resolve() in ((root / ".env").resolve(), (root / "server/.env").resolve()):
    sys.exit("WF_CONFIG 必须指向独立的客户端配置文件。")
if not check:
    envfile = root / "server/.env"
    if not envfile.exists():
        envfile = root / ".env"
        if envfile.exists():
            print("沿用根目录旧服务端配置。新配置请单独维护 server/.env。")
    if envfile.is_file():
        for key, value in dotenv_values(envfile).items():
            if key in server_keys and value is not None:
                os.environ.setdefault(key, value)
    os.environ["PYTHON_DOTENV_DISABLED"] = "1"
    desktop["WF_CONFIG"] = str(settings)
    options = dotenv_values(settings, interpolate=False)
else:
    options = {}

def client_setting(name, default):
    if not desktop.get(name) and not options.get(name):
        desktop[name] = str(default)
    return desktop.get(name) or options[name]

python = client / ".venv/bin/python"
if not python.is_file():
    python = root / ".venv/bin/python"
python = client_setting("WF_PYTHON", python)
client_setting("WF_CLIENT_HOME", root / "var/client")
if not shutil.which(python):
    sys.exit("未找到客户端 Python，请检查 WF_PYTHON 或 client/.venv。")
if subprocess.run([python, "-E", "-s", "-B", "-c", "import client.engine.cli"],
                  env=desktop, stderr=subprocess.DEVNULL).returncode:
    sys.exit("客户端 Python 或依赖不可用，请按 client/README.md 检查。")
electron = client / "node_modules/electron"
if not (shutil.which("npm") and shutil.which("node")
        and (client / "node_modules/.bin/vite").is_file()
        and (electron / "path.txt").is_file()
        and (electron / "dist" / (electron / "path.txt").read_text().strip()).is_file()):
    sys.exit("请按 client/README.md 准备 Node.js、前端依赖和 Electron 运行时。")

with ExitStack() as cleanup:
    if check:
        home = cleanup.enter_context(tempfile.TemporaryDirectory())
        app = create_app(home=home, password=secrets.token_urlsafe(24), standalone=True)
        host, port = "127.0.0.1", 0
    else:
        host = os.getenv("WF_HOST", "127.0.0.1")
        if host not in ("127.0.0.1", "localhost", "::1"):
            sys.exit("本机启动脚本只支持回环地址，独立部署请按 server/README.md 启动。")
        if host == "localhost":
            host = "127.0.0.1"
        port = os.getenv("WF_PORT", "8001")
        if not port.isdecimal() or not 1 <= int(port) <= 65535:
            sys.exit("请将 WF_PORT 设为 1–65535 之间的端口号。")
        if subprocess.run(["npm", "run", "build"], cwd=client, env=desktop).returncode:
            sys.exit("客户端构建失败，请检查上方诊断。")
        try:
            app = create_app()
        except Exception as exc:
            sys.exit(f"本机服务启动失败（{type(exc).__name__}）。请检查服务端配置、首次管理员密码及数据库权限。")

    cleanup.callback(app.db.engine.dispose)
    channels = {}
    try:
        server = create_server(app, map=channels, host=host, port=int(port),
                               threads=int(os.getenv("WF_THREADS", "4")))
    except OSError:
        sys.exit("无法监听本机端口，请检查 WF_HOST、WF_PORT 及端口占用。")
    worker = threading.Thread(target=server.run, daemon=True)
    worker.start()
    def stop():
        # Waitress owns its sockets. Schedule close on its event loop.
        server.trigger.pull_trigger(lambda: wasyncore.close_all(channels))
        worker.join(timeout=5)
        server.task_dispatcher.shutdown()
    cleanup.callback(stop)
    url = f"http://{'[::1]' if host == '::1' else host}:{server.effective_port}"
    with build_opener(ProxyHandler({})).open(url + "/api/health", timeout=5) as resp:
        health = json.load(resp)
    if health.get("status") != "ok" or health.get("version") != "1.2":
        sys.exit("本机服务健康检查失败，请检查服务端版本。")
    if check:
        print("自检通过。客户端依赖可用，临时 SQLite 服务与 /api/health 正常。")
    else:
        desktop["WF_PORT"] = str(server.effective_port)
        if host == "::1":
            client_setting("WF_URL", url)
        print(f"本机管理页 {url}/，数据库 {app.db.backend}。客户端显式 WF_URL 优先。", flush=True)
        subprocess.run(["open", url + "/"], env=desktop, check=False)
        sys.exit(subprocess.run(["npm", "start"], cwd=client, env=desktop).returncode)
PY
