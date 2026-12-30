# 数据、协议与服务接口

[拉取源码](../README.md#拉取源码)后，从根目录分别[启动服务端](../server/README.md)和[运行客户端](../client/README.md#开发环境)。

## 存储分工

- `server/router` 分派 HTTP 请求并管理会话，`server/service` 实现授权与分发，`server/repository` 通过 SQLAlchemy ORM 写入资源、关系和业务记录。`server/schema` 包含账号变更检查。`shared/protocol.py` 在两端校验资源定义。
- `shared/database.py` 和 `shared/resources.py` 提供两端共用的存储实现。`client/engine/storage.py` 与 `server/database/models.py` 分别选择本端迁移 SQL 初始化 SQLite，再映射 ORM。SQLite 启用外键、WAL 和事务。独立服务端另有 [OceanBase MySQL 模式适配与迁移](../server/README.md#数据库选择与回退)，从相同的服务端 SQL 派生表结构。两端数据库独立，主键无须跨库一致。跨端按 UUID、版本和内容摘要比对。
- 每个客户端账号工作区和服务端必须使用不同的数据目录。初始化时 `.workflow-init.lock` 仅用于跨进程互斥，初始化完成后自动释放锁，备份时可保留该文件，运行中请勿删除。
- `client.db` 和 `server.db` 存元数据、引用和映射。步骤脚本位于各自工作目录的 `steps/<本地版本主键>/main.py`。同目录的 `manifest.json` 保存可还原的资源定义，排除 Python 代码。流程和助手仅保存版本引用、编排及参数定义。写入时先生成完整临时目录，再原子重命名并提交索引。事务失败时清理未提交目录。异常断电可能留下孤立文件。
- 客户端另有 `owner.uuid`、`proofs`、`temp` 和 `logs`。日志按执行 ID 记录节点路径、状态、耗时和错误码，不记录原始业务参数。备份应在应用停止后保存整个工作目录。服务端备份还须包括独立的签名密钥。
- `docs/database` 中的 HTML 描述完整规划。部分表仅完成建表和 ORM 映射，当前界面能力以根目录说明为准。两份空库使用普通回滚日志便于只读查看，业务程序打开实际工作库时启用 WAL。
- 升级脚本用于对应 v1.1 表结构。已用旧版空库比对升级后字段、外键与索引。只应在完成备份的副本上先验证。历史脚本清单、来源、摘要和授权需要单独核验与补录。已有 v1.2 服务端库首次启动时会在事务中自动补充用户删除时间字段，保留原有数据。v1.1 仍需单独迁移。

## 资源格式

可运行的声明在 [client/demos/title.py](../client/demos/title.py)。传输层使用扁平对象，名称以代码为准。

| 字段 | 语义 |
|---|---|
| uuid / version / kind | 固定 UUID、三段版本号和 step、workflow 或 assistant |
| name / description / scenarios | 名称、区别于名称的任务说明和至少一条使用场景 |
| input_schema / output_schema | 根类型 object，字段需带类型和说明。空对象须说明原因。限制外部引用 |
| code | 仅步骤可包含此字段。入口为 execute(inputs, context)，返回 JSON 对象 |
| dependencies / capabilities / confirm_required | 精确包名与版本、声明的系统能力、逐步授权时是否确认该实例 |
| nodes | 引用目标 uuid 和 version，实例 id、前驱 depends_on、入参 bindings |
| nodes[].loop | 仅助手的流程节点可选。count 为 1–10000 的总轮次或 0 表示持续循环，interval_seconds 为 1–86400 秒。可选的 group 标识循环组。省略 loop 时跟随上游执行 |
| outputs | 组合资源对外输出。支持 input、node、constant 来源。节点来源通过节点 ID 和字段路径定位 |

流程按节点数组顺序执行。助手根据前驱关系并行调度，最多 5 个工作线程。只有全部必需前驱完成后才启动后续流程。桌面操作互斥锁仅在同一个宿主进程内有效。脚本默认超时 60 秒，最多 3600 秒，默认不重试。当前重试仅适用于标记幂等的连接被拒绝错误。并行分支已有外部副作用时不提供事务回滚。

同组成员使用相同的 `loop`，例如 `{"group":"g1","count":3,"interval_seconds":10}`。`group` 必须匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`。每组至少两个成员，共用一个计数器和一次轮间等待。组内沿用原始依赖，跨组依赖要求前一组的所有成员完成后下一组才能开始。执行前检查合并后的依赖图不含环。分组不会修改保存的输入映射或增添可供绑定的端口。

助手中的 `loop` 节点每轮执行后，所有相连的下游流程都会按依赖顺序执行，并按已有的 `bindings` 读取本轮输出。等本轮下游全部完成后，若仍有下一轮，再等待 `interval_seconds` 秒。独立分支不会随该循环重跑。循环内的流程及下游步骤可通过 `context.get("iteration")` 读取从 1 开始的轮次。嵌套时内层按每份新输入从 1 重新计数，轮次不能用作跨运行的业务标识。事件中的 `iteration` 标记本轮，`loop_wait` 表示本轮及其下游已结束、正在等待下一轮。

按次数循环在最后一轮完成后，按 `outputs` 返回最终结果。草稿中的持续循环连同下游只试跑一轮。下游写文件、发送消息等操作每轮都会执行，业务去重由流程负责。

客户端首次打开账号库时执行数据升级，将 SQLite 的 `user_version` 从 12 更新到 13，表结构不变。升级、保存与下载都在写事务内按 UUID 比较三段数字版本。兼容的本机依赖从步骤向流程、助手逐层同步。仍被引用的签名或接口不兼容的依赖仅供原编排使用。提交成功后删除已清理版本对应的本机文件，服务端继续采用不可变版本。

## HTTP 接口

通过 `POST /api/login` 提交 `login` 和 `password`。访问令牌有效期为 1 小时，业务请求使用 `Authorization: Bearer <token>`。浏览器管理台沿用 1 小时登录有效期，在当前标签页的 `sessionStorage` 保存访问令牌，刷新时通过 `GET /api/me` 复核权限。

桌面端登录时附加请求头 `X-Workflow-Desktop: 1`，响应会额外返回 `refresh_token`。主进程在访问令牌过期前使用 `Authorization: Bearer <refresh_token>` 请求 `POST /api/session/refresh`。成功后使用响应中的 `token`、`refresh_token` 和 `user` 更新同一会话。每次续期后，新的访问令牌有效期为 1 小时，续期凭据有效期从该次续期起重新计算 30 天。

窗口最小化或运行任务期间，主进程仍会自动续期。网络恢复或系统唤醒后会重试。访问令牌已过期时，须联网续期成功才能恢复工作区访问。主进程仅在内存中保留续期凭据，不保存密码。手动退出或关闭工作区后需要重新登录。

服务器按账号和会话核对审计表中的签发与注销记录。注销只撤销当前会话，修改账号资料、重置密码、停用或删除用户会使该账号所有旧会话失效，失效的会话无法续期。路径中的 id 为目标服务器内部主键。

| 方法 | 路径 | 功能 |
|---|---|---|
| GET | /api/health | 版本、表数量和健康状态 |
| POST | /api/login | 登录，桌面端可请求续期凭据 |
| POST | /api/session/refresh | 使用续期凭据更新同一桌面会话 |
| GET | /api/me | 校验会话，返回当前用户 user |
| POST | /api/logout | 撤销本次登录的会话 |
| GET, POST | /api/departments | 管理员查询、创建一二级部门 |
| POST, DELETE | /api/departments/{id} | 管理员编辑或删除部门 |
| GET, POST | /api/users | 管理员查询和创建账号，查询可按 department_id 筛选 |
| POST | /api/users/{id} | 管理员修改普通用户的 login、display_name、employee_no、department_id、is_active |
| POST | /api/users/{id}/password | 管理员提交 password，重置普通用户密码或修改本人密码 |
| DELETE | /api/users/{id} | 管理员删除普通用户，释放账号和工号，保留资源归属和审计历史 |
| GET | /api/prompts | 已登录用户获取当前非空补充提示词 |
| GET | /api/prompts/{kind}/versions | 管理员查看 step、workflow 或 assistant 的发布历史 |
| POST | /api/prompts/{kind} | 管理员发布 content，提交空字符串可恢复内置规则 |
| GET | /api/metrics | 管理员查看 CPU、内存和存储占用 |
| GET | /api/library | 共享库元数据、使用场景、输入输出、审核与风险状态 |
| POST | /api/resources/preflight | 仅接收 uuid、version、kind 和 hash 清单，返回缺失、复用、冲突或无权分发 |
| GET, POST | /api/resources | 当前用户可见资源。桌面提交完整 manifest 和缺失项 items，按闭包原子校验，失败回滚 |
| GET | /api/resources/{id}/access | 返回本账号可以管理的共享对象及依赖路径 |
| POST | /api/resources/{id}/recipients | 已审核资源所有者提交 query，匹配账号、姓名或工号，也可按部门筛选和分页 |
| GET | /api/resources/{id} | 仅所有者与管理员可查看版本原始定义 |
| POST | /api/resources/{id}/review | 管理员提交 approved 和 high_risk |
| POST | /api/resources/{id}/share | 指定 user_id 或由所有者批量提交 user_ids，revoke 为 true 时撤销，对该资源的已审核版本生效 |
| POST | /api/resources/{id}/delegate | 依赖所有者对根版本下的指定 path 或 paths 授权或撤销 |
| POST | /api/resources/{id}/disable | 停用版本，同时撤销涉及该版本的未使用下载凭证 |
| POST | /api/resources/{id}/prepare | 受理并确认完整调用路径，生成签名清单和一次性票据 |
| POST | /api/download | 提交 ticket，原用户限次领取 ZIP |
| POST | /api/resources/{id}/permit | 为本地执行请求独立许可，普通资源可离线 7 天，任一路径含高风险资源时必须联网 |

下载票据默认 5 分钟，临时包有效期 30 分钟。当前启动服务时清理过期包。普通撤权对新请求生效，紧急停用使未使用票据失效。离线期间无法及时获取撤权信号。服务端请求受理时按完整路径检查一次权限。下载时校验账号、票据状态和包摘要。执行许可与下载票据用途独立。

下载客户端验证签名、目标账号、版本摘要及引用闭包后写入本地。用户只看到直接取得的根资源，受限依赖不能通过平台单独运行。原生执行无法阻止取得本机文件的用户在平台之外读取或运行代码。静态检查仅用于格式校验。
