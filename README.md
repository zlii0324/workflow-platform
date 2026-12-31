# WorkflowStudio

桌面端 `0.1.0`，平台接口 `1.2`。用户用账号密码登录，在本机编写和运行 Python 步骤、流程和助手。主动上传的版本进入服务端，审核和授权后才能分发。

从主界面左上方打开「[平台 AI](docs/platform-ai.md)」，可以对话、运行助手、创建助手、流程和步骤，也可将任务交给本机 OpenCode CLI。在助手画布上可设置循环和[条件分支](docs/resident.md#给流程连线设置条件)。循环默认每轮结束后等待 10 秒再从起点执行，直到手动停止或满足[退出循环条件](docs/resident.md#按条件退出整个循环)。[本轮结束](docs/resident.md#按条件结束本轮)时，有数据且满足连线条件的下游仍会处理本轮结果。在「[长期运行助手](docs/resident.md)」中查看和停止后台任务。

桌面端默认开启「[OpenCode 接入](docs/opencode.md)」，启动时会自动合并本机 OpenCode V1 配置。登录工作区后，可直接从 OpenCode 搜索、运行助手或创建步骤、流程及助手。助手画布与 [OpenCode MCP](docs/opencode.md#用-opencode-按邮件主题分流) 均可用[正则表达式](docs/resident.md#按邮件主题匹配正则表达式)设置连线、本轮结束和退出循环条件。平台复用终端已安装的 OpenCode 和它的模型配置，无需另装或重复配置密钥。

## 拉取源码

首次使用需要仓库访问权限。以下示例使用 Windows PowerShell，后续命令默认从仓库根目录执行。

```powershell
git clone https://github.com/zlii0324/workflow-platform.git
Set-Location workflow-platform
```

已有检出时，进入仓库，先备份运行数据并保存本地修改，再执行 `git switch main` 和 `git pull --ff-only origin main`。可用 `git rev-parse --short HEAD` 记录构建版本。Git 不含安装包、运行时下载缓存或个人配置。历史 ZIP 中的界面、安装包和路径可能已过期，请以当前提交为准。

## 选择部署方式

| 目标 | 操作 |
|---|---|
| Windows 重新打包 | 按[构建指南](docs/installation.md)准备前端和缓存，再运行 `py -3.13 client/packaging/build.py windows --cache client/packages`。输出在 `client/out/` |
| 多人共用账号与共享库 | 先[部署独立服务端](server/README.md)，再给各终端安装标准客户端并[配置连接](client/README.md#连接服务端)。服务端无需 npm |
| 一台电脑断网试用 | 在构建命令末尾加 `--standalone`。安装名称含 `Standalone` 的版本，留空 `WF_URL`，首次设置本机 `admin` 密码。默认[管理页](http://127.0.0.1:18765/)随应用启停 |
| 本地源码开发 | 一个终端[启动服务](server/README.md)，另一个终端[启动客户端](client/README.md#开发环境)。在同机可使用默认地址 `http://127.0.0.1:8001` |
| 只试运行引擎 | 安装[客户端 Python 依赖](client/README.md#开发环境)，执行 `.\client\.venv\Scripts\python.exe -m client.engine.cli demo`。此命令会在 CLI 工作目录写入示例 |

**标准客户端不含服务端**。标准版和源码客户端留空 `WF_URL` 时连接本机 8001 端口。跨机器连接需配置内网 HTTPS 地址和服务端公钥。单机版指定 `WF_URL` 后也只连接指定的服务。

## 目录和数据

| 目录 | 内容 |
|---|---|
| [client/](client/) | Electron、React、`engine/` Python 执行引擎、客户端迁移、`requirements.txt` 和 `packaging/` 打包工具 |
| [server/](server/) | Python API、原生 HTML 管理页、服务端迁移和独立的 `requirements.txt` |
| [shared/](shared/) | 公共协议、存储和文件操作实现。部署任一端均须保留该目录和相应端的迁移 SQL |
| [tests/](tests/) 和 [demo.py](demo.py) | 两端集成测试与临时数据演示。运行方法见[开发检查](docs/v1.2-gap-review.md#可重复的开发检查) |

- 源码配置分开存放。服务端使用 `server/.env`，客户端使用 `client/.env`。升级旧检出时请按两端的模板分别迁移配置，仅 macOS 的 `start-local.command` 在缺少 `server/.env` 时兼容根目录旧配置中的服务端字段。勿把服务端会话密钥、管理员密码或 `signing.key` 分发到终端。
- 桌面端按 `WF_CLIENT_HOME/accounts/<服务地址摘要>/<账号 UUID>/` 隔离工作区，每个工作区有独立的 `client.db` 和 `steps/`。独立服务端可[优先连接 OceanBase](server/README.md#数据库选择与回退)，在 `var/server/` 保存步骤文件、签名密钥及使用 SQLite 时的 `server.db`。**两端禁止共用数据目录**。
- **升级前退出客户端，备份配置、完整工作区和单机版的本机服务数据。** 首次打开旧工作区会自动清理步骤、流程和助手的旧版本。本机编排会同步接口兼容的依赖，保留仍被引用的必要文件。服务端历史不受影响。独立服务端停止后备份整个 `WF_SERVER_HOME` 和 `server/.env`。恢复后核对公钥再开放访问。

## 首次使用

登录桌面端后默认打开「助手库」。左侧本机资源分为「助手库」「流程库」「步骤库」。新工作区从空库开始，客户端不会自动创建示例。旧工作区已经载入的资源仍可在对应分类中找到。

三个库共用当前账号的自定义分类。点「新增分类」或「管理分类」可先建空分类，点击分类标题可折叠或展开。删除分类会保留资源。要删除所选资源，请用详情右上角的「删除」。具体范围见[本机分类和删除](client/README.md#本机分类和删除)。

按分类筛选后，可以[批量上传](client/README.md#上传授权和下载)本机资源。管理台按同名分类汇总步骤、流程和助手，支持全选待审核项后批量通过或驳回。

可以从共享库下载已授权的助手，也可以按[创建第一个助手](client/README.md#创建第一个助手)手动搭建。开发者可在独立目录用 [Python CLI 示例](client/demos/README.md)验证串行处理、并行汇总和 Excel 读写。

## 登录与共享验收

| 操作 | 预期结果 |
|---|---|
| 管理员新建一、二级部门和普通账号 A、B，分配部门、工号和初始密码 | 两人均可登录桌面端，普通用户不能管理账号 |
| A 按[操作指南](client/README.md#创建第一个助手)创建「标题清理助手」，在 `text` 中输入 `  Hello World  ` 并运行 | 输出 `{"text":"Hello World"}`，首尾空格已去除 |
| A 将助手、流程与步骤设为同一分类，上传助手时全选缺失依赖。管理员按该分类筛选，核对后批量通过 | 同一分类下可查到三类资源，服务器复用相同版本，未审核资源无法分发 |
| A 在「共享库 → 管理共享」按部门筛选并勾选 B，依赖所有者在「依赖授权」选择调用路径 | B 能下载助手。底层步骤不会因此获得独立运行权，部门变动不会自动改名单 |
| B 下载并在线运行，随后 A 撤销共享，B 联网重试 | 首次输出与 A 一致，撤权后无法再次获得执行许可。已下载文件仍留在本机 |
| 管理员按工号查询、编辑、停用、启用并重置 B 密码，最后删除测试账号 | 停用后不能登录，重置后旧密码无效。删除保留历史资源和审计记录，重建同名账号不继承权限 |

步骤在当前账号工作区的 venv 中运行。客户端会自动创建环境，优先从本机 Wheel 目录安装，缺包时可设置 [WF_PIP_INDEX_URL](docs/dependencies.md#内网-pip-镜像) 从内网 pip 镜像自动下载。构建机的 [pip 与 npm 镜像](docs/installation.md#1-检查工具)单独配置。无第三方依赖时使用空 venv。

仅运行已核查的脚本及依赖。Python 子进程具有当前系统用户的权限，取消任务无法撤销文件写入或外部操作。

登录后可在左侧「[AI 访问凭证管理](docs/llm.md#个人-ai-设置)」填写 API 地址、密钥、模型和协议。测试连接后保存即可使用，个人设置只对当前设备、服务器和账号生效。

## 2026-12-29 变更

- [工程方案](docs/change-plan-2026-12-29.md) · [逐项验收与限制](docs/acceptance-2026-12-29.md) · [管理台交互与专业度评审](docs/admin-review.md)
- 登录页可直接编辑「本机配置」并保存生效。在线管理员还可设置输出目录与内网依赖源。升级后需重新登录。
- 在 macOS 上可先运行 `./start-local.command --check`，确认临时服务与本机依赖可用。双击脚本会以项目环境启动实际开发服务与桌面端。

## 更多文档

- [客户端操作与 Excel 文件](client/README.md#文件输入与导出) · [业务依赖、内网 pip 与离线 Wheel](docs/dependencies.md) · [模型配置和提示词](docs/llm.md)
- [接口、权限与资源格式](docs/development.md) · [手动上传与分发联调](docs/transfer.md) · [v1.2 对照检查](docs/v1.2-gap-review.md)
- 数据库结构与字段说明 · [客户端 29 表](docs/database/client.html) · [服务端 43 表](docs/database/server.html)
- 只读样例空库 · [客户端](docs/database/client.db) · [服务端](docs/database/server.db)
- 建库与升级 SQL · [客户端](client/migration/) · [服务端](server/migration/)
