# 独立服务端

按[根目录说明](../README.md#拉取源码)拉取代码，在仓库根目录执行命令。运行只需 `server/`、`shared/` 和带 venv、pip、SQLite 的 64 位 CPython 3.13。Flask 和 Waitress 直接提供 API 与原生 HTML 管理页，无需 Node.js、npm、桌面客户端或单独的数据库服务。当前仅支持 `WF_ENV=dev` 和 SQLite。测试、生产环境模板与 OceanBase 尚不能直接使用。

## 安装 Python 依赖

Windows 内网部署时先在 PowerShell 指定实际 pip 镜像。服务端无需配置 npm，真实地址和凭据请勿提交到 Git。

```powershell
$env:PIP_INDEX_URL = 'https://pypi.intra.example/simple/'
```

在同一窗口安装服务端依赖，末尾会生成一个随机串，供新部署填写 `WF_SECRET`。

```powershell
py -3.13 -m venv server/.venv
.\server\.venv\Scripts\python.exe -m pip install -r server/requirements.txt
if (!(Test-Path server/.env)) { Copy-Item server/.env.example server/.env }
.\server\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_hex(32))"
notepad server/.env
```

Linux 或 macOS 可先设置 `export PIP_INDEX_URL=https://pypi.intra.example/simple/`，替换为实际内网地址。执行以下命令后用编辑器打开 `server/.env`。

```sh
python3.13 -m venv server/.venv
server/.venv/bin/python -m pip install -r server/requirements.txt
test -f server/.env || cp server/.env.example server/.env
server/.venv/bin/python -c "import secrets; print(secrets.token_hex(32))"
```

断网部署时，在同系统、同架构和同 Python 版本的联网机器上先执行 `python -m pip download --only-binary=:all: -r server/requirements.txt -d server-wheels`。将下载目录带到服务器，在上面的 `pip install` 后加 `--no-index --find-links server-wheels`。客户端标准版的打包缓存不含完整服务端依赖。

## 首次启动前

服务端只加载按[服务端模板](.env.example)创建的 `server/.env`，进程环境变量优先。请在 `server/.env` 修改以下字段，已有服务保留原数据目录和密钥。

| 字段 | 设置 |
|---|---|
| `WF_ADMIN`、`WF_ADMIN_PASSWORD` | 默认账号 `admin`。首次启动前替换开发密码，使用独立的 8–128 位密码。建号后在管理页改密码 |
| `WF_SECRET` | 使用上面生成的随机串，留空时每次启动都会使旧会话失效 |
| `WF_SERVER_HOME` | 默认 `var/server`，相对于启动目录。长期使用时建议改成服务账号可写的持久目录绝对路径，禁止与客户端共用 |
| `WF_HOST`、`WF_PORT`、`WF_THREADS` | 默认 `127.0.0.1`、`8001`、`4`。多机访问建议在同机配置 HTTPS 反向代理 |

## 启动和验收

Windows PowerShell 使用以下命令。Linux 或 macOS 执行 `server/.venv/bin/python -m server.app`。

```powershell
.\server\.venv\Scripts\python.exe -m server.app
```

1. 保持终端运行。记录启动时显示的 **64 位十六进制服务端公钥**，通过可信渠道交给终端管理员。
2. 打开[健康检查](http://127.0.0.1:8001/api/health)，确认 `status` 为 `ok`。登录[管理页](http://127.0.0.1:8001/)，先建部门，再到「用户管理」新建普通账号。
3. 多机使用时，将内网 HTTPS 入口的 `/` 和 `/api/` 转到 `http://127.0.0.1:8001`。保留 `Authorization` 请求头，避免 API 重定向，允许最高 100 MiB 的请求。仅修改监听地址无法提供 HTTPS。
4. 从另一台终端检查 HTTPS 下的管理页与 `/api/health`，确保浏览器、Electron 和内置 Python 均信任证书链。按[客户端连接说明](../client/README.md#连接服务端)设置 `WF_URL` 和 `WF_PUBLIC_KEY` 后登录。

用 `Ctrl+C` 停止前台服务。停机后完整备份 `WF_SERVER_HOME`，包括 `server.db`、`steps/`、`signing.key` 等文件，另行保护 `server/.env`。恢复时使用同批备份，核对公钥。切勿把服务端密钥、配置或管理员密码分发到客户端。
