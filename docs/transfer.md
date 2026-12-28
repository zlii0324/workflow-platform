# 手动上传和分发联调

只需验证一遍完整链路时，在装有[两端依赖的测试环境](v1.2-gap-review.md#可重复的开发检查)运行 `python demo.py` 即可。该演示在临时目录创建独立的账号和服务。

下文会写入持久数据。先[拉取源码](../README.md#拉取源码)，在第一个终端按[服务端说明](../server/README.md)启动隔离测试服务。记录启动公钥，登录管理页创建普通成员账号。第二个终端从仓库根目录执行以下 Windows PowerShell 命令，先按[客户端说明](../client/README.md#开发环境)准备 Python 虚拟环境，无需启动 Electron。

## 作者上传

CLI 直接读取当前终端环境变量，不加载 `client/.env`，也不会自动追加账号目录。请分别指定作者、成员的空工作目录，禁止与服务端共用。下面以测试管理员兼任作者为例。每条联网命令单独提示输入密码。

```powershell
$py = (Resolve-Path .\client\.venv\Scripts\python.exe).Path
$ref = '8bf9dacc-acc1-4742-912a-000000000004@1.0.0'
$env:WF_URL = 'http://127.0.0.1:8001'
$env:WF_PUBLIC_KEY = Read-Host '粘贴独立核对的 64 位十六进制公钥'
$env:WF_LOGIN = 'admin'
$env:WF_CLIENT_HOME = Join-Path $PWD 'var/author'
& $py -m client.engine.cli seed
& $py -m client.engine.transfer upload $ref
& $py -m client.engine.transfer list
```

逐项核对上传范围，取消任意一项会终止整批上传。在管理页分别审核两个步骤、一个流程及一个助手，全部批准。只将「报表标题助手」共享给普通成员。示例中三个依赖的所有者均为作者，逐条批准下列调用路径。未授权时，成员申请下载会失败。

```powershell
& $py -m client.engine.transfer delegate $ref /normalize
& $py -m client.engine.transfer delegate $ref /normalize/trim
& $py -m client.engine.transfer delegate $ref /normalize/upper
```

## 成员下载与运行

沿用同一个终端和服务配置，切换账号和工作目录。请勿在成员目录载入本地示例，以免复用已有版本。记录登录时输出的成员 UUID。下载只导入资源，运行前核查全部代码文件。

```powershell
$env:WF_LOGIN = Read-Host '输入普通成员账号'
$env:WF_CLIENT_HOME = Join-Path $PWD 'var/member'
& $py -m client.engine.transfer list
& $py -m client.engine.transfer download $ref
& $py -m client.engine.transfer run $ref docs/input.json
```

普通资源首次在线运行后，在许可有效期内可关闭服务，保留同一目录和配置复跑。

```powershell
$env:WF_ACCOUNT_UUID = Read-Host '输入刚才登录的成员 UUID'
& $py -m client.engine.transfer offline $ref docs/input.json
```

预期输出 `{"result":"HELLO 本地工作流"}`。重新启动服务并撤销共享后，再次申请下载应失败。作者可给 `delegate` 命令追加 `--revoke` 撤销单条授权。测试高风险策略时，应先发布新版本并在审核时标记高风险，之后每次运行均需联网。
