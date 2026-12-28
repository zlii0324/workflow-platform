# 手动联调

只验证整条链路时，运行根目录的 `python demo.py` 即可。下面的步骤会创建持久化数据，适合验证桌面程序和共享服务器独立工作。命令行从当前进程环境读取配置，服务端会额外加载项目根目录的 `.env`。开发机上的作者和成员应分别指定工作目录。

## 作者上传

1. 在第一个终端按根目录说明启动服务端，保留启动时输出的公钥。使用管理员网页创建一个普通账号。
2. 在第二个终端设置 `WF_PUBLIC_KEY` 为通过可信渠道获得的 64 位十六进制公钥，`WF_URL` 默认为 `http://127.0.0.1:8001`。远程访问要求 HTTPS。设置 `WF_LOGIN=admin`，`WF_CLIENT_HOME` 指向空的作者工作目录。每条联网命令单独提示输入密码。
3. 执行以下命令。逐项核对上传范围。取消任意一项会终止整批上传。

```bash
python -m client.cli seed
python -m client.transfer upload 8bf9dacc-acc1-4742-912a-000000000004@1.0.0
python -m client.transfer list
```

4. 在管理页分别审阅两个步骤、一个流程及一个助手，全部批准。只将“报表标题助手”授权给普通账号。
5. 示例中三个依赖的所有者均为作者。用作者账号逐条批准下列调用路径。若只共享助手而没有授予所需依赖权限，准备下载会失败。

```bash
python -m client.transfer delegate 8bf9dacc-acc1-4742-912a-000000000004@1.0.0 /normalize
python -m client.transfer delegate 8bf9dacc-acc1-4742-912a-000000000004@1.0.0 /normalize/trim
python -m client.transfer delegate 8bf9dacc-acc1-4742-912a-000000000004@1.0.0 /normalize/upper
```

## 普通成员运行

1. 切换 `WF_LOGIN` 至刚创建的账号，`WF_CLIENT_HOME` 指向另一个空目录。保留相同的服务地址与公钥。列出可见版本，记录登录输出的账号 UUID。不要在成员目录载入本地示例，否则相同内容会命中已存在的本地版本。
2. 执行下列命令。下载只导入资源，运行前会显示代码文件路径供检查。

```bash
python -m client.transfer list
python -m client.transfer download 8bf9dacc-acc1-4742-912a-000000000004@1.0.0
python -m client.transfer run 8bf9dacc-acc1-4742-912a-000000000004@1.0.0 docs/input.json
```

3. 首次在线运行普通资源后，设置 `WF_ACCOUNT_UUID` 为成员账号 UUID。使用相同目录和配置，即使服务已关闭也能在许可有效期内复跑。

```bash
python -m client.transfer offline 8bf9dacc-acc1-4742-912a-000000000004@1.0.0 docs/input.json
```

4. 有效结果是 `{"result":"HELLO 本地工作流"}`。如需反向验证，将底层步骤标记为高风险后再开始新一轮审核测试，或在管理页撤销共享后再次申请新包。已审核过的不可变版本若要改变风险策略，当前实现需要发布新版本。用 `delegate ... --revoke` 可撤销单条依赖授权。
