# 工作流平台 v1.2 · 桌面端与管理服务

步骤是 Python 代码块，流程串联步骤，助手组合流程。用户用管理员分配的账号登录桌面端，在本机保存和运行，再自行选择上传。服务端负责账号管理、认证、存储、审核、授权和分发，执行发生在客户端的原生 Python 子进程中。

**独立运行**　使用 [macOS 或 Windows 安装包](docs/installation.md)，首次打开设置本机管理员密码。需要团队共享时指定统一服务器。侧栏「本机配置」可定位模型和依赖配置文件。

**源码验证方式**　用 Python 3.13 安装依赖后运行 `python demo.py`。全程使用本机回环地址、临时账号和独立临时目录。演示只处理一段文本，退出时清理临时数据。无须配置模型、连接内网或单独安装 SQLite。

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

## 1　运行演示

在解压后的项目根目录执行。下面任选一种环境。开发时请使用自带 sqlite3 模块的 CPython 3.13。首次安装依赖需要可用的包源。

**Windows PowerShell**

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe demo.py
```

**macOS 或 Linux**

```bash
python3.13 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python demo.py
```

演示先在作者客户端创建“整理空格”和“英文转大写”两个步骤，将其串为一个流程，再生成“报表标题助手”。随后启动独立 HTTP 服务，创建普通成员，完成上传、逐版审核和按路径授权。成员只在目录里看到助手。下载验签后取得执行许可，在客户端运行得到 **HELLO 远端开发版**。最后关闭服务，重新打开成员本地库，验证离线复跑和两份调试快照。

后文 `python` 均指上面的虚拟环境解释器。可激活环境或直接使用绝对路径。

## 2　分别启动组件

### 服务端和管理页

复制 `.env.example` 为根目录的 `.env`，在首次启动前核对开发密码。执行 `python -m server.app`，在同一机器打开 [管理页](http://127.0.0.1:8001/) 或 [健康检查](http://127.0.0.1:8001/api/health)。这些是本机地址。当前源码包没有公开访问地址。

- 本机开发模板中的初始账号为 `admin`，密码为 `Admin123`，仅用于回环地址上的一次性开发测试。首次初始化可自行指定密码。数据库已有管理员时修改环境变量不会覆盖原密码。
- 登录后选择「用户管理 → 新建用户」，填写账号、姓名、初始密码（8–128 位）和可选工号。普通用户登录桌面端，只有管理员能使用管理页。
- 在「用户管理」按姓名、账号、工号或启用状态查询。管理员可修改普通用户的账号、姓名和工号，重置密码、停用、启用或删除用户，也可以修改自己的密码。管理员账号受保护。
- 临时限制访问可选择「停用」。删除会移除账号的角色和资源访问权限，保留历史资源和审计记录。重新创建同名账号会生成新的 UUID，不继承原账号权限或本地工作区。
- 默认数据位于 `var/server/`。首次启动生成服务端签名私钥，控制台只显示公钥。私钥与数据库都须妥善保存。不要把运行目录加入版本库或发给客户端。
- `.env.example.test`、`.env.example.prod` 仅预留配置。开发版只接受 `WF_ENV=dev`。OceanBase 集成和真实生产部署尚未进行。

### 桌面客户端

使用 Node.js 24。在项目根目录将环境变量 `WF_PYTHON` 设置为虚拟环境的 Python 绝对路径。Windows PowerShell 可用 `$env:WF_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path`，macOS 或 Linux 可用 `export WF_PYTHON="$PWD/.venv/bin/python"`。

```bash
cd desktop
npm ci
npm run build
npm start
```

先启动服务端，再用分配的账号和密码登录。桌面端从进程环境或项目根目录的 `.env` 读取 `WF_URL`，未指定时连接本机的 `WF_PORT`（默认 8001）。在左下角可以退出登录。

第一次登录后可选择“载入示例”。打开报表标题助手，选择本机运行，输入 `{"text":"  hello   World  "}`，确认后得到 `{"result":"HELLO WORLD"}`。桌面端在有效会话内支持短时断网使用本地资源。开发环境安装 Electron 需要对应平台二进制文件，详见 [桌面说明](desktop/README.md)。

桌面端按服务地址和账号 UUID 分开保存本地资源。升级前未绑定账号的数据仍留在原目录，系统不会自动归给首个登录者。开发者可在项目根目录运行 `python -m client.cli demo` 单独测试本机库。与临时演示不同，这条命令会在当前用户目录持久保存四个示例版本。默认工作目录为 `~/.workflow-local`，可通过 `WF_CLIENT_HOME` 指定。开发时建议每个账号使用独立目录。

### 画布与共享

新建流程时拖入步骤并串联。新建助手时可建立并行分支，再将分支连入同一流程进行汇合。点击卡片设置字段映射。保存版本后，在资源详情选择「上传到服务器」。管理员审核通过后，在「共享库 → 管理共享」指定人员及依赖授权。详见[客户端操作说明](desktop/README.md)。

## 3　边界与验证记录

| 范围 | 已实现 | 尚未交付 |
|---|---|---|
| 本地编辑 | 三级资源修订，画布连线、汇合、自动与手动映射、草稿恢复、分类和标签 | 版本差异对比、完整英文界面 |
| 执行 | 动态入参表单、草稿调试、单步、指定起点、暂停与取消、受控依赖自动安装和环境复用、脱敏本机记录 | 跨进程桌面互斥、完整主机前提检测 |
| 共享 | 桌面端及命令行上传下载、审核、按两级部门筛选人员并授权、依赖路径授权、离线许可与紧急停用 | 完整角色编辑、账号自助维护 |
| 服务端 | Flask、Waitress、SQLAlchemy ORM、SQLite、文件存储、管理网页、账号密码登录 | OceanBase、OSS、企业单点登录、定时备份与清理、负载测试 |
| 模型 | 步骤生成、流程与助手编排、候选筛选、发送前预览、连接测试、提示词版本和回滚 | 目标模型实测、远端库检索 |
| 交付 | Windows x64 EXE、macOS arm64 PKG、内置解释器与本机服务、组件清单 | 企业证书签名、公证、干净系统上的安装和升级实测 |

**执行权限**　脚本在当前操作系统账号下执行，具备该账号可用的权限。用户能查看已下载的本机文件。请先检查所有依赖脚本，只有在信任其行为时才运行。取消或超时无法撤销已经发生的文件或应用修改。业务依赖从获准的 Wheel 目录或内网镜像安装，不使用系统环境中偶然存在的包。

**初版远端验证范围**　Linux、Python 3.13、SQLite、Node.js 24。Python 30 项和桌面逻辑 5 项自动测试通过，另通过 HTTP 演示、管理端浏览器联调、桌面页面与 Python CLI 联调、Waitress 启动及登录验证。桌面预览通过 Chromium 和测试桥接完成。Electron 的原生弹窗使用模拟回执，未对 Windows、macOS 或受管设备作实机验收。

```bash
python -m server.database.check docs/database
python -m unittest discover -s tests -v
python demo.py
cd desktop
npm test
npm run build
```
