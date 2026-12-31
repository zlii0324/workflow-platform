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
| nodes[].conditions | 仅助手的流程节点可选。键为直接前驱的实例 ID，值为该连线的执行条件 |
| nodes[].end_round | 循环范围内的流程节点可选。满足条件时，先让符合连线条件的下游处理本轮有效产出，再结束这一轮 |
| nodes[].exit_loop | 可选，限持续循环中的流程。流程成功返回且条件命中时，退出整个助手的所有循环 |
| nodes[].loop | 仅助手的流程节点可选。新编排 count 固定为 0，表示持续循环，interval_seconds 为 1–86400 秒。可选的 group 标识循环组。省略 loop 时跟随上游执行 |
| outputs | 组合资源对外输出。支持 input、node、constant 来源。节点来源通过节点 ID 和字段路径定位 |

流程按节点数组顺序执行。助手根据前驱关系并行调度，最多 5 个工作线程。只有全部必需前驱完成后才启动后续流程。桌面操作互斥锁仅在同一个宿主进程内有效。脚本默认超时 60 秒，最多 3600 秒，默认不重试。当前重试仅适用于标记幂等的连接被拒绝错误。并行分支已有外部副作用时不提供事务回滚。

### 助手连线条件

条件保存在下游节点上。例如，`"conditions":{"check":{"op":"eq","path":"/record/status","value":"ready"}}` 表示前驱 `check` 的输出中，`record.status` 为文本 `ready` 时执行。一个前驱可以触发多个分支，一个节点的所有前驱条件都满足时才会执行。被跳过的节点不能触发下一条连线。

| `op` | 判断规则 |
|---|---|
| `empty` / `not_empty` | 判断为空或非空。可用 `path` 指定字段，省略则检查全部输出。缺失字段视为空。 |
| `eq` / `ne` | 按 `path` 选取文本、数值或布尔字段，与同类型的 `value` 比较。文本比较值最多 1024 个字符。缺失字段两种条件都不命中。敏感字段、文件字段只允许判空。 |
| `regex` | `path` 必须指向普通文本字段，`value` 为 1 到 1024 个字符的 RE2 表达式。使用 `search` 查找匹配片段。缺失或非文本值不命中。 |
| `always` | 只要前驱成功即满足，包括结果为空的情况。不得提供 `path` 或 `value`。 |

未指定条件的连线使用默认规则。普通流程在前驱成功后执行，循环中的流程还会检查本轮输入。显式条件只替换当前连线的默认判断，不改变参数绑定。参见[画布操作示例](resident.md#给流程连线设置条件)。

例如，`{"op":"regex","path":"/record/subject","value":"(?i)^ticket-\\d+$"}` 匹配工单号主题。JSON 中的反斜杠需要转义，在画布中直接填写 `(?i)^ticket-\d+$`。画布、客户端执行引擎和共享库共用 `shared/branch_regex.py`，使用 `google-re2` 校验。正则只负责判断，不提取或改写输出。

### 退出整个循环

在持续循环节点、同组成员或跟随执行的流程上设置 `exit_loop`，例如 `"exit_loop":{"op":"eq","path":"/done","value":true}`。支持上表的 `empty`、`not_empty`、`eq`、`ne` 和 `regex`，不支持 `always`。未设置条件时持续运行，直至手动停止。脚本失败、超时和工作区关闭仍会中止任务。

每个流程成功后先检查自己的 `exit_loop`。任一命中就取消整个助手的轮间等待，跳过尚未启动的流程，等已启动的并行流程收尾，不再进入下一轮。该规则覆盖所有独立循环和嵌套循环。触发流程记录 `loop_exit`，未启动的流程记录 `skipped`，助手正常结束记录 `success`，这些事件均含 `loop_exited: true`。后台事件和日志不保存判断值。参见[退出循环示例](resident.md#按条件退出整个循环)。

### 提前结束本轮

在持续循环或 `count > 1` 的循环范围内，可给循环节点、同组成员或跟随执行的流程设置 `end_round`。它是针对节点自身输出的单个条件，沿用上表的运算符和字段规则。例如，在检查流程上设置 `"end_round":{"op":"empty","path":"/emails"}`，表示邮件列表为空时结束本轮。`{"op":"always"}` 表示该流程成功后始终结束本轮。

未命中 `exit_loop` 时，先判断 `end_round`，再判断后续连线。若命中，按每条连线从该节点实际读取的字段判空，未映射字段时检查整个输出。读取结果全为空时跳过该分支，即使连线设为 `always` 或 `empty`。有数据时仍需满足连线条件。并行汇合要求各路都满足条件，组内等待关系不参与判空。助手输出按映射字段保留命中节点的有效结果，省略其空字段和被跳过节点的结果。

本轮下游处理完后才开始计时。嵌套时，结束条件标记该节点所属的最内层循环。外层结束本轮时，内层可处理本次输入，外层进入下一轮前不会重复处理这份输入。独立循环不受影响。提前结束仍计作一轮。

因本轮结束而跳过节点时，`skipped` 事件带有 `round_ended: true`。对应的 `loop_wait` 事件也会带上这个标记，空轮还会标记 `no_output: true`。持续循环在间隔结束后重新运行，用户可在「长期运行助手」中手动停止。此条件不拦截真实异常，也不改变退出账号或关闭客户端时停止任务的行为。参见[按条件结束本轮](resident.md#按条件结束本轮)。

### 助手循环

同组成员使用相同的 `loop`，例如 `{"group":"g1","count":0,"interval_seconds":10}`。`group` 必须匹配 `^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`。每组至少两个成员，共用一个计数器和一次轮间等待。组内沿用原始依赖，跨组依赖要求前一组的所有成员完成后下一组才能开始。执行前检查合并后的依赖图不含环。分组不会修改保存的输入映射或增添可供绑定的端口。

在循环范围内，默认按每条连线的 `bindings` 检查前驱的本轮输出。来自同一前驱的映射值全部为空时，跳过依赖它的下游。没有字段映射的依赖按前驱的整个输出判断。空对象、空数组、空白文本和 `null` 算空，`0` 和 `false` 有效。对象按各字段递归判断，任一字段有数据即视为非空。数组只判断长度。并行汇合时不会用旧结果代替本轮空值，独立分支正常执行。仅对执行成功且通过输出校验的数据判空。脚本异常、返回 `None` 或不符合 Schema 的输出仍会报错。

空轮或所有分支未命中都不会终止持续循环。本轮结束后等待 `interval_seconds` 秒，再从循环流程的第一步开始执行。组合循环从组内的起始流程重新开始，组外前置流程不会随之重跑。要让整个助手从头执行，在「组合循环」中全选流程。

为兼容旧版定义，执行引擎仍按原次数运行已保存的有限循环（`count` 为 1–10000）。编辑时转换为持续循环，重新保存前不改变已保存版本。草稿中的持续循环只试跑一轮。下游写文件、发送消息等操作由流程负责去重。

循环内的流程及下游步骤可通过 `context.get("iteration")` 读取从 1 开始的轮次。嵌套时内层按每份新输入从 1 重新计数，轮次不能用作跨运行的业务标识。事件中的 `iteration` 标记本轮。`skipped` 说明节点未执行，`loop_wait` 说明正在等待下一轮。上游无产出导致的跳过及空轮等待会标记 `no_output: true`。连线条件不满足导致的跳过会标记 `condition_unmet: true`。

### 客户端资源升级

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
| GET | /api/resources/{id} | 仅所有者与管理员可查看版本原始定义。管理台请求还返回当前版本状态、审核结果、风险标记和资源级共享账号 ID |
| POST | /api/resources/{id}/review | 管理员提交 approved 和 high_risk |
| POST | /api/resources/{id}/share | 指定 user_id 或由所有者批量提交 user_ids，revoke 为 true 时撤销，对该资源的已审核版本生效 |
| POST | /api/resources/{id}/delegate | 依赖所有者对根版本下的指定 path 或 paths 授权或撤销 |
| POST | /api/resources/{id}/disable | 停用版本，同时撤销涉及该版本的未使用下载凭证 |
| POST | /api/resources/{id}/prepare | 检查完整调用路径，生成签名清单。提交 `{"direct":true}` 直接返回 ZIP，提交 `{}` 返回一次性票据 |
| POST | /api/download | 提交 ticket，原用户限次领取 ZIP |
| POST | /api/resources/{id}/permit | 为本地执行请求独立许可，普通资源可离线 7 天，任一路径含高风险资源时必须联网 |

新客户端用列表中选定的版本 ID 申请下载，以用户选定的 UUID、版本号校验签名清单。服务端批量读取版本、审核和授权信息，再按每条引用路径核验权限。直传模式在同一事务内签发并消费票据，记录分发、下载审计和包摘要，直接返回 `application/zip`，不在服务器保存临时 ZIP。

旧客户端仍可申请票据，新客户端收到旧版服务端的 JSON 票据时会继续调用 `/api/download`。下载票据默认 5 分钟，临时包有效期 30 分钟。启动服务时清理过期包。普通撤权对新请求生效，紧急停用使未使用票据失效。离线期间无法及时获取撤权信号。执行许可与下载票据用途独立。

下载客户端验证签名、目标账号、版本摘要及引用闭包后写入本地。用户只看到直接取得的根资源，受限依赖不能通过平台单独运行。原生执行无法阻止取得本机文件的用户在平台之外读取或运行代码。静态检查仅用于格式校验。
