# WorkflowStudio 内网测试手册

桌面安装包版本 `0.1.0`，平台接口版本 `1.2`。用户用账号密码登录，在本机编写和运行 Python 步骤、流程和助手。只有主动上传的版本才进入共享库。

| 测试任务 | 从哪里开始 | 需要准备 |
|---|---|---|
| 一台电脑断网试用 | 第 1 节 → 第 4 节 | Windows x64 或 Apple 芯片 Mac 的安装包 |
| 多人共用账号库和共享库 | 第 2 节 → 第 3 节 → 第 4 节 | 一台内网服务器、内网 HTTPS 入口、各终端的安装包 |
| 在内网重新生成 Windows 安装包 | 第 5 节 | 完整离线包、CPython **3.13.13**、Go **1.24+** |

将 `WorkflowStudio-0.1.0-Intranet.zip` 完整解压到可写目录。**以下命令都从解压后的 `WorkflowStudio` 根目录执行**。这里有源码、`installers/`、`packages/` 和 `SHA256SUMS`。单独克隆 Git 仓库不含安装包和离线缓存。

使用前核对可信渠道提供的摘要。Windows PowerShell 可将下列结果与清单中同名文件的 SHA-256 对照。Linux 可运行 `sha256sum -c SHA256SUMS`，macOS 用 `shasum -a 256 -c SHA256SUMS`。

```powershell
Get-FileHash .\installers\* -Algorithm SHA256 | Format-List
Select-String -Path .\SHA256SUMS -Pattern 'installers/'
```

## 1. 单机断网试用

安装包内置 Electron、Python、SQLite 和本机服务。基础功能无需预装开发工具、接入模型或连接外网。测试包未做企业证书签名或 Apple 公证，受管终端请先办理软件准入。

| 平台 | 运行 `installers/` 中的文件 | 用户数据目录 |
|---|---|---|
| Windows x64 | `WorkflowStudio-0.1.0-Windows-x64.exe` | `%LOCALAPPDATA%\WorkflowStudio` |
| macOS arm64 | `WorkflowStudio-0.1.0-macOS-arm64.pkg` | `~/Library/Application Support/WorkflowStudio` |

1. Windows 确认安装到当前用户目录，可选桌面快捷方式和立即启动。Mac 安装后从「应用程序」打开。**准备接入中央服务的电脑请先按第 3 节配置，再启动。**
2. 单机模式保持 `settings.env` 的 `WF_URL=` 为空。首次打开自行设置 `admin` 密码（8–128 位），再用该账号登录。每台电脑拥有独立的账号库和共享库。
3. 点击侧栏「管理后台」，或在本机打开 [管理页](http://127.0.0.1:18765/)。退出整个应用后本机服务停止。端口被占用时，可在 `settings.env` 修改 `WF_LOCAL_PORT` 后重启。

## 2. 部署一台中央测试服务器

只需在服务器上做一次。使用带 `venv`、`pip` 和 `sqlite3` 的 64 位 CPython 3.13。服务端使用 Flask、Waitress 和 SQLite，不需要 Go、Node.js 或单独安装数据库。当前仅支持 `WF_ENV=dev`，`test`、`prod` 和 OceanBase 尚不可用。

### 2.1 按服务器系统离线安装

Windows x64 使用 PowerShell。

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --no-index --find-links .\packages\win-wheels -r requirements.txt
if (!(Test-Path .env)) { Copy-Item .env.example .env }
.\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_hex(32))"
notepad .env
```

Linux x86_64 需要 glibc 2.34 或以上，可用 `getconf GNU_LIBC_VERSION` 检查。macOS arm64 使用同一组命令，将首行改为 `wheels=mac-wheels`。

```sh
wheels=linux-wheels
python3.13 -m venv .venv
.venv/bin/python -m pip install --no-index --find-links "packages/$wheels" -r requirements.txt
test -f .env || cp .env.example .env
.venv/bin/python -c "import secrets; print(secrets.token_hex(32))"
```

### 2.2 首次启动前编辑服务器根目录的 `.env`

将下面两个占位值换成自定管理员密码和上一步生成的随机串。建议把 `WF_SERVER_HOME` 改成安装目录之外、服务账号可写的持久目录绝对路径。已有服务请沿用原目录和密钥。

```dotenv
WF_ENV=dev
WF_HOST=127.0.0.1
WF_PORT=8001
WF_THREADS=4
WF_SERVER_HOME=var/server
WF_ADMIN=admin
WF_ADMIN_PASSWORD=请替换为独立的管理员密码
WF_SECRET=请替换为生成的随机串
```

模板默认密码仅供本机开发，即使前面有反向代理也要更换。`WF_ADMIN_PASSWORD` 只在首次建管理员时生效，以后在管理页改密码。`WF_SECRET` 留空会导致重启后原有会话失效。限制 `.env` 的访问权限，禁止随安装包、源码或日志分发。

### 2.3 启动并检查

Windows PowerShell 执行 `.\.venv\Scripts\python.exe -m server.app`。Linux 或 macOS 执行 `.venv/bin/python -m server.app`。保持终端运行，记录启动时显示的 **64 位十六进制服务端公钥**，通过可信渠道分发给终端管理员。

1. 在服务器本机打开 [健康检查](http://127.0.0.1:8001/api/health)，确认 `status` 为 `ok`。打开 [管理页](http://127.0.0.1:8001/) 用刚设置的账号登录。
2. 默认仅监听本机 HTTP。请在同机配置内网 HTTPS 反向代理，将 `/` 和 `/api/` 转发至 `http://127.0.0.1:8001`，保留 `Authorization` 请求头，避免 API 重定向。上传请求上限为 100 MiB，代理也要允许相应大小。
3. 从另一台终端访问内网域名下的 `/api/health` 和管理页。请确认终端浏览器、Electron 和内置 Python 均信任完整证书链。只改监听地址为 `0.0.0.0` 无法提供 HTTPS，桌面端拒绝非本机 HTTP 地址。

## 3. 让各台桌面端连接中央服务

按第 1 节安装。首次启动前将 `desktop/settings.example.env` 复制到各自用户数据目录，命名为 `settings.env`。已有文件直接编辑。也可在已启动的应用中点「本机配置」定位文件。Windows 可执行下列命令。

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'WorkflowStudio'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$file = Join-Path $dir 'settings.env'
if (!(Test-Path $file)) { Copy-Item .\desktop\settings.example.env $file }
notepad $file
```

替换示例域名和公钥。地址填服务根地址，不加 `/api`。同机连接中央服务测试时可用 `http://127.0.0.1:8001`，其他电脑必须使用内网 HTTPS 地址。

```dotenv
WF_URL=https://workflow.example.internal
WF_PUBLIC_KEY=粘贴服务器启动时显示的完整公钥
```

完全退出并重新打开应用，使用中央账号登录。指定 `WF_URL` 后不会启动独立服务。进程环境变量优先于文件，受管终端可用 `WF_CONFIG` 指向已有配置文件。**桌面端仅需公钥，切勿复制服务器的 `signing.key`、`.env` 或管理员密码。**

## 4. 验收账号、运行和共享

| 操作 | 预期结果 |
|---|---|
| 管理员创建一、二级部门，在「用户管理」新建作者 A 和接收人 B，分配部门、工号和初始密码 | 两人均可登录桌面端，普通用户不能管理账号 |
| A 选择「载入示例」，运行「报表标题助手」，在 `text` 字段输入 `  hello   World  ` 并确认 | 输出 `{"result":"HELLO WORLD"}` |
| A 上传助手，预检后勾选缺失的流程与步骤，管理员逐版审核通过 | 服务器复用已存在的相同版本，未审核资源无法分发 |
| A 在「共享库 → 管理共享」按部门筛选并明确勾选 B，各依赖所有者在「依赖授权」选择调用路径 | B 能看到助手，无需独立取得底层步骤的运行权。部门人员变动不会自动改名单 |
| B 下载到本地、验签并在线运行，随后 A 撤销共享，B 联网重试 | 首次输出与 A 一致，撤权后无法再次获得执行许可。已下载文件仍留在本机 |
| 管理员按工号查询、编辑、停用、启用并重置 B 密码，最后删除测试账号 | 停用后不能登录，重置后旧密码无效。删除保留历史资源和审计记录，重建同名账号不继承原权限 |

只运行已核查的脚本及依赖。Python 子进程具有当前系统用户的权限，取消任务无法撤销已写入的文件或外部操作。

**可选的源码自测**　在第 2.1 节完成后运行 `.\.venv\Scripts\python.exe demo.py` 或 `.venv/bin/python demo.py`。演示使用临时目录和账号，覆盖上传、审核、授权、验签和离线复跑，预期包含 `HELLO 远端开发版`。同一解释器加 `-m unittest discover -s tests -v` 可运行 Python 测试。

### 4.1 Excel 文件输入和导出

1. 准备一份不含敏感数据的 `.xlsx`，首张表放一行表头、两行带首尾空白的文本，中间插入一行空行。
2. 选择「步骤库 → + 步骤 → Excel 模板 → 调试」。在「选择文件」中选源工作簿，点击「另存为」指定**尚不存在**的新 `.xlsx`。检查脚本后继续确认执行。
3. 点击「复制路径」定位并打开新文件。应写入 3 行、移除 1 行，原文件保持不变。模板只保留首张表的数据，公式按纯文本写入，不保留样式、其他工作表、宏和外链。再次写入同一路径应被拒绝。
4. 可以保存为步骤，再在流程画布把 `result` 绑定到下一步的文件入参。共享的是步骤定义与依赖声明，接收者运行时选择自己的文件。更多格式见[文件参数](desktop/README.md#文件输入与导出)。

随包提供 `packages/excel-wheels/`，含 `openpyxl==3.1.5` 和 `et_xmlfile==2.0.0`。安装包在默认目录为空且未配置自定义来源时直接使用内置副本，首次执行在本机离线安装。已配置受管目录或镜像时，请先审批并加入这两个 Wheel。

## 5. 在内网重新打包 Windows x64

**复用已编译的界面时**，准备 CPython **3.13.13** 和 Go **1.24+**，确保 `py`、`go` 在 PATH 中。该方式无需 npm 或服务端虚拟环境。保留 `packages/downloads` 中的 `electron-verified.zip` 和 `python.zip`、`packages/win-wheels` 以及 `packages/ui`。保留 `packages/excel-wheels` 以便把 Excel 依赖一并打入安装包。

```powershell
py -3.13 --version
go version
py -3.13 packaging/build.py windows --cache packages --prebuilt-ui
Get-FileHash .\dist\WorkflowStudio-0.1.0-Windows-x64.exe -Algorithm SHA256
```

构建会打印新 EXE 的路径和摘要。新产物位于 `dist/`，请单独记录摘要并在目标 Windows 电脑验证安装、重装和启动。`--prebuilt-ui` 使用缓存的渲染界面，修改 `desktop/src/` 后必须重新编译。

**改过界面时**，另备 Node.js 24 和含锁定依赖的内网 npm 源或完整 npm 缓存。以下 PowerShell 命令用离线包内的 Electron 运行时打包，跳过 npm 的 Electron 二进制下载。

```powershell
Push-Location desktop
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
try {
    npm.cmd ci --include=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败，请检查内网 npm 源或本地缓存' }
} finally {
    Remove-Item Env:ELECTRON_SKIP_BINARY_DOWNLOAD
    Pop-Location
}
py -3.13 packaging/build.py windows --cache packages
```

完全断网且已有完整 npm 缓存时可给 `ci` 加 `--offline`。离线包的 `packages/ui` 不提供 npm 依赖缓存。macOS 构建条件见[安装和构建](docs/installation.md)。

## 6. 模型、依赖和数据备份

- **模型可选**。在终端 `settings.env` 填 `WF_LLM_BASE_URL`、`WF_LLM_ALLOWED_HOSTS` 和内网实际模型 ID `WF_LLM_MODEL`。`WF_LLM_PROFILE` 默认 `auto`，自定义 DeepSeek 别名可选 `deepseek`，网关不接受扩展参数时选 `compatible`。`WF_LLM_API_KEY` 仅在受控终端配置。重启后测试连接。内置提示词在 [prompts.cjs](desktop/prompts.cjs)，管理员可按资源类型补充和回滚规则。
- **业务依赖**。默认从桌面用户数据目录的 `wheelhouse/` 读取已审核的 Wheel，也可指定 `WF_WHEELHOUSE`。交付包中的 `packages/*-wheels` 供平台安装或打包使用。除随包提供的 Excel 模板依赖外，其他业务包及其依赖须另行准备。
- **升级前备份**。退出所有桌面应用，复制每台电脑的整个用户数据目录，包含 `settings.env`、`client/` 和单机模式的 `server/`。中央服务用 `Ctrl+C` 停止后，备份完整 `WF_SERVER_HOME`（含 `server.db`、资源文件和 `signing.key`）并单独保管 `.env`。恢复时使用同一批备份，核对公钥后再开放访问。

**从 Git 检出调试**　源码仓库不包含 `packages`。有内网源时可跳过 `--no-index --find-links …`，从获准的 Python 包源安装 `requirements.txt`。源码客户端的启动步骤见[开发环境](desktop/README.md#开发环境)，使用 Excel 模板需在项目 `.env` 中配置 `WF_WHEELHOUSE` 为两个 Wheel 所在的绝对目录。手工准备缓存见[安装和构建](docs/installation.md)。

## 7. 常见问题

| 现象 | 检查项 |
|---|---|
| 重启后看似丢了数据 | 工作区按服务地址和用户 UUID 隔离。检查域名、端口、账号和 `WF_CONFIG`，切换地址不会迁移旧数据 |
| 登录失败或提示公钥不符 | 先查健康接口、HTTPS 证书、登录账号状态和服务端原始公钥。勿清空公钥绕过核对 |
| 多人测试时看不到共享资源 | 确认连接同一中央服务、版本已审核、接收名单正确、全部依赖路径已授权 |
| 断网后无法重新登录 | 中央模式登录需要服务在线。有效会话内可短时使用本地资源，已导入的普通资源还需有效缓存许可，高风险资源每次都须联网 |
| 找不到 Wheel 或提示多个匹配项 | 检查 Python 版本、处理器架构和缓存目录。Windows 打包要求每个锁定依赖恰有一个匹配 Wheel，勿混入其他平台的包 |

## 文档导航

| 查看内容 | 文件 |
|---|---|
| 桌面端与安装 | [客户端操作](desktop/README.md) · [安装和构建](docs/installation.md) |
| AI 与依赖 | [模型配置与提示词](docs/llm.md) · [离线 Wheel 及内网镜像](docs/dependencies.md) |
| 规范对照、缺口与验收 | [v1.2 对照检查](docs/v1.2-gap-review.md) |
| 初版界面存档 | [客户端](docs/desktop.png) · [管理端](docs/admin.png) |
| ERD、表用途、字段、约束及关系 | [客户端 29 表](docs/database/client.html) · [服务端 43 表](docs/database/server.html) |
| SQLite 空库，供只读检查 | [客户端](docs/database/client.db) · [服务端](docs/database/server.db) |
| 从零建库及 v1.1 升级 SQL | [客户端](client/migration/) · [服务端](server/migration/) |
| 接口、权限与资源格式 | [开发说明](docs/development.md) |
| 使用手动上传和分发命令 | [联调步骤](docs/transfer.md) |
