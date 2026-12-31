# 独立服务端

按[根目录说明](../README.md#拉取源码)拉取代码，在仓库根目录执行命令。运行只需 `server/`、`shared/` 和带 venv、pip、SQLite 的 64 位 CPython 3.13。Flask 和 Waitress 直接提供 API 与原生 HTML 管理页，无需安装 Node.js、npm 或桌面客户端。独立服务支持 OceanBase 的 MySQL 模式和本地 SQLite，单机版固定使用本地 SQLite。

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

## 数据库选择与回退

首次启动前选用开发、测试或生产模板。进程环境中的值优先于 `server/.env`。真实数据库账号和密码请用部署系统的密钥管理功能注入环境变量。**原消息涉及的旧凭据须先轮换**，同步更新服务后撤销旧凭据。请勿将凭据写入模板、命令行、前端、日志或 Git。

| 配置 | 含义 |
|---|---|
| `WF_ENV` | `dev`、`test` 或 `prod`。测试和生产环境禁用开发默认口令，未配数据库凭据时需明确指定 `sqlite` |
| `WF_DB_BACKEND` | 默认 `auto`，有凭据时优先连接 OceanBase，连接失败记录告警和错误码后使用 `WF_SERVER_HOME/server.db`。开发环境无凭据直接使用 SQLite。`oceanbase` 禁止回退，`sqlite` 禁止远程连接 |
| `WF_OB_HOST`、`WF_OB_PORT`、`WF_OB_DATABASE` | 默认测试库 `nd-test-dbcloud.catlbattery.com`、`2883`、`digital_divide`。生产模板预留独立地址，部署前务必核实实例、租户和库名 |
| `WF_OB_USER`、`WF_OB_PASSWORD` | 完整账号及密码，支持账号中包含租户和集群名。也可以仅设置 `WF_DATABASE_URL`，使用 `mysql+pymysql` 格式并对账号密码中的特殊字符做 URL 编码 |
| `WF_OB_CA` | 建议设置为内网受信任 CA 的 PEM 文件路径，以便校验数据库端证书和主机名 |

请先准备独立的 MySQL 模式数据库，使用有建表、索引、引用和读写权限的服务账号。升级时还需要相应的 ALTER 权限。连接方式可参阅 [OceanBase 的 PyMySQL 指南](https://en.oceanbase.com/docs/common-oceanbase-database-10000000003682411)。本项目在 [适配代码](database/oceanbase_schema.py) 中从 [server.sql](migration/server.sql) 派生 MySQL 表结构，转换索引列长度和授权唯一约束，首次创建 43 个业务表及一个记录版本和串行化写操作的 `wf_schema` 表。重启核对字段和主键，自动补齐旧版账号软删除列。请先在目标租户演练，特别核对外键、生成列唯一索引和事务超时。

**两个数据库独立保存数据。** 回退时账号、权限与审核记录按本机库生效，首次建立本机库要配置初始管理员密码。未配置完整、同名表冲突、建表或迁移失败会中止启动。运行中断线会报告错误，不向另一数据库重放操作。恢复远端前应停写，备份两库并核对回退期间的变更。需要强制只使用远端账号时，请设置 `WF_DB_BACKEND=oceanbase`。远端元数据仍引用本机的 `steps/`、`packages/` 与 `signing.key`，应同时备份远端库和服务数据目录。

## 从已有 SQLite 迁移到空 OceanBase

1. 在原 SQLite 服务完成 v1.2 升级后，停止全部实例并备份完整的 `WF_SERVER_HOME`、配置、签名密钥和目标数据库。保留原路径与 `WF_SECRET`。如仅需新建空服务，可跳过迁移。
2. 配置上述远端凭据和地址。在首次启动远端服务**之前**，于仓库根目录用服务端 Python 执行 `python -m server.database.migrate --copy-to-empty`。此命令强制使用远端目标，不走回退。源库只读，业务表非空时拒绝导入，绝不覆盖或合并数据。
3. 命令先检查 SQLite 完整性和外键，再按依赖顺序复制 43 个表，核对行数并重新读取各版本文件。任一校验失败会回滚本次数据事务。建表 DDL 与数据事务分开，若创建中断，请核对已建表并从备份恢复后再试。
4. 首次验收用 `WF_DB_BACKEND=oceanbase` 启动，核对启动日志中的当前数据库、管理员账号、公钥、资源、共享授权和下载。确认无误后可改回 `auto`。回滚时先停写，恢复同批 SQLite 和文件备份，设置 `WF_DB_BACKEND=sqlite` 后重启。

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

## 管理台与会话

[管理台使用与验收](../docs/admin-review.md)包含环境白名单、快捷搜索、筛选和批量操作说明。刷新后管理台会读取当前标签页的令牌，再向服务端核对会话、有效期与管理员权限。升级前签发的令牌需重新登录。保持 `WF_SECRET` 稳定才能在服务重启后继续使用未过期、未注销的会话。

## 下载失败排查

客户端和服务端都升级后，「共享库 → 下载到本地」可在一次请求内返回签名 ZIP，无需读写 `packages/`。仍需服务账号能读 `steps/`、能访问数据库并写入分发与审计记录。只升级一端会沿用旧版临时包和票据流程。

请记录错误码、12 位排查编号和发生时间，通过 `WF_SERVER_HOME/logs/downloads.log` 中的 `ref` 检索同一次失败。单个日志文件上限 1 MiB，另保留 3 份轮转文件。服务端日志也会输出同一条诊断，磁盘已满时优先查看进程输出。诊断记录包含错误码、可用时的分发编号、异常类型、系统错误号以及可用的项目模块和行号。不要收集或传递登录令牌、一次性下载票据、脚本正文和业务输入。

| 反馈 | 处置 |
|---|---|
| 503 `PACKAGE_WRITE` 或 `PACKAGE_READ` | 检查服务账号对 `packages/` 的读写权限、剩余空间和文件占用，恢复后重试。 |
| 410 `PACKAGE_MISSING` | 核对包保留时间、清理任务以及多实例的文件存储是否一致，重新申请下载。 |
| 409 `PACKAGE_CORRUPT` | 停止使用该包并检查存储完整性，重新生成和验证。不要跳过验签。 |
| 503 `PACKAGE_DB` | 用排查编号查找 `db_code`，对照同时间的数据库日志检查连接、锁等待与事务超时，恢复服务后重新请求。 |
| 503 且无平台错误码 | 先核对同一时间网关和服务端的访问日志。若后端未收到请求，检查内网代理、转发地址、上游健康状态与超时设置。 |
| 500 `PACKAGE_INTERNAL` | 用排查编号、服务端版本和时间定位未分类异常，复核相关调用及部署差异。 |

读取失败会回滚本次票据消费。已成功使用的票据仍只能兑换一次。收到 403 时另行核对账号、有效期、审核、停用和依赖授权。收到空响应或网络超时，先核对当前结果再操作。
