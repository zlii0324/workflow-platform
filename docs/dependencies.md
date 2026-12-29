# 步骤的虚拟环境与自动安装

在步骤编辑器「运行设置与依赖」中每行填一项精确版本，例如 `openpyxl==3.1.5`。首次运行时，客户端自动创建 venv、获取获准的依赖并安装。无需在脚本里调用 pip 或手动激活环境。**即使没有第三方依赖，步骤也使用空 venv，此时不下载包。**

## Windows 配置

在线管理员在「本机配置」中选择 Wheel 目录、内网 pip 镜像、内部 CA 和超时。保存后从下一次准备依赖开始生效。若部署静态白名单或直接改文件，源码版编辑 `client/.env`，安装版编辑 `%LOCALAPPDATA%\WorkflowStudio\settings.env`，改完后重启客户端。CLI 联调时请改用当前终端的同名环境变量。

### 内网 pip 镜像

如果已有 pip 镜像，使用它提供的 Simple API 根地址。把下方的 `.example` 地址换成真实地址，勿将内部地址或凭据提交到 Git。运行时必须显式配置 `WF_PIP_INDEX_URL`，仅设置[开发和构建用的 `PIP_INDEX_URL`](installation.md#1-检查工具)不会自动启用脚本下载。

```dotenv
WF_PIP_INDEX_URL=https://pypi.intra.example/simple/
WF_PIP_CERT=
WF_WHEELHOUSE=C:\WorkflowStudio\wheels
WF_PACKAGE_INDEX=
WF_PACKAGE_LOCK=
WF_DEPENDENCY_TIMEOUT=120
```

- 本机目录可选。设置镜像后需显式填写 `WF_WHEELHOUSE` 才会优先检查本机目录，留空时直接使用镜像。本机包能满足全部依赖时无需访问镜像，缺包时按需从内网 pip 镜像下载。客户端不会自动回退到公网 PyPI。
- 建议使用 HTTPS。内网自签发证书可用 `WF_PIP_CERT=C:\WorkflowStudio\corp-ca.pem` 指定受信任的 CA 文件绝对路径。仅内网 Simple 源支持 HTTP。索引页与 Wheel 下载链接须使用相同的协议、主机和端口，URL 中禁止携带账号密码。
- 只接收兼容的 Wheel，不接受源码包或依赖中的直接 URL。管理员需确保镜像提供步骤及其间接依赖的匹配版本。`WF_DEPENDENCY_TIMEOUT` 是准备环境的总时限，默认 120 秒，可设 1–3600 秒。
- `WF_PIP_INDEX_URL` 与 `WF_PACKAGE_INDEX`、`WF_PACKAGE_LOCK` 均互斥。选用下面的离线目录或静态源方案时清空 `WF_PIP_INDEX_URL` 和 `WF_PIP_CERT`。

### 只用本机目录

将管理员审核过的 `.whl` 文件直接放在 `C:\WorkflowStudio\wheels` 下。准备与 Windows x64、Python 3.13 匹配的直接及间接依赖。此模式信任整个目录，建议普通用户只有读取权限。

```dotenv
WF_PIP_INDEX_URL=
WF_PIP_CERT=
WF_WHEELHOUSE=C:\WorkflowStudio\wheels
WF_PACKAGE_INDEX=
WF_PACKAGE_LOCK=
WF_DEPENDENCY_TIMEOUT=120
```

### 内网静态目录和白名单

将下面的示例域名换成实际内网地址。管理员需在同一 HTTPS 静态目录提供获准的 Wheel，并在终端分发只读的 JSON 白名单。`WF_PACKAGE_INDEX` 填文件根地址，不填 pip 的 `/simple` 索引页。仅配置本机目录和白名单也可按摘要限制本地包。

```dotenv
WF_PIP_INDEX_URL=
WF_PIP_CERT=
WF_WHEELHOUSE=C:\WorkflowStudio\wheels
WF_PACKAGE_INDEX=https://packages.intra.example/wheels/
WF_PACKAGE_LOCK=C:\WorkflowStudio\wheel-lock.json
WF_DEPENDENCY_TIMEOUT=120
```

下面的 `wheel-lock.json` 可用于[项目锁定的两份 Excel 依赖](../client/packaging/build.py)。以 UTF-8 无 BOM 保存。键为相对于镜像根地址的路径，值为审核过的 64 位小写 SHA-256。文件名必须唯一，子目录用 `/` 分隔。本机目录只按文件名查找。

```json
{
  "openpyxl-3.1.5-py2.py3-none-any.whl": "5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2",
  "et_xmlfile-2.0.0-py3-none-any.whl": "7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa"
}
```

可在管理员机器上用 PowerShell 核对原始文件摘要。增加包时，一并更新镜像和白名单。

```powershell
Get-FileHash C:\WorkflowStudio\wheels\*.whl -Algorithm SHA256 |
    ForEach-Object { "$(Split-Path $_.Path -Leaf) $($_.Hash.ToLowerInvariant())" }
```

- 本机能满足完整依赖时无需访问镜像。缺包时只从已配置的内网 HTTPS 静态目录获取白名单内文件。摘要不符立即停止。
- 静态源须解析到内网地址，使用受信任的证书链。禁止 URL 凭据、重定向、源码包及依赖中的直接 URL，不读取环境代理。静态源缺少白名单时不能下载。

### Excel 模板

模板声明 `openpyxl==3.1.5`，同时需要间接依赖 `et_xmlfile==2.0.0`。可按[缓存准备步骤](installation.md#2-首次准备缓存)获取这两份 Wheel。源码版可将 `WF_WHEELHOUSE` 指向已审核的 `client/packages/excel-wheels/` 的绝对路径。

未配置镜像或自定义目录时，安装版默认检查用户数据目录的 `wheelhouse/`。当目录中没有 Wheel、未指定其他来源或白名单，且安装包包含 Excel 依赖时，使用内置副本。配置受管来源后需在该来源提供这两个包。

## 执行和缓存

1. 客户端在第一个步骤执行前，合并整张流程或助手图中所有步骤的依赖声明。相同包声明了不同版本时，先统一版本再运行。
2. 每个账号工作区独立缓存环境。首次准备时，客户端创建 `environments/<缓存键>/venv/`。有第三方依赖时，客户端从获准来源获取 Wheel，用 `pip --python` 指向该 venv 的解释器，并以 `--no-index` 只安装已暂存和检查的 Wheel。系统 Python、客户端自身的开发环境和服务端均不安装业务依赖。
3. 每个脚本由该 venv 的 Python 解释器执行。与 `venv/` 同级的 `requirements.txt` 锁定实际安装的直接、间接依赖版本和摘要，`seal` 用于检查完整性。再次运行前验证缓存，校验通过后可离线复用。脚本仍具有当前系统用户的权限，请仅运行可信代码。
4. 缓存键考虑工作区和解释器位置、Python 版本、平台、精确声明及适用的来源配置和白名单内容。**旧版 `packages/` 缓存不再使用，也不会原位迁移。** 升级后首次运行有依赖的步骤时，需能访问获准的轮包来源。

AI 编排只做本地预检，不连接镜像或安装包。完整解析与校验在运行前执行。

## 验证和排错

新建步骤，保留默认的 `text` 输入和输出，填好名称、说明和场景。将代码替换为下方内容，暂不声明依赖。点击「调试」并传入任意文本，预期返回 `{"text":"venv"}`。

```python
import sys

def execute(inputs, context):
    return {"text": "venv" if sys.prefix != sys.base_prefix else "未隔离"}
```

- 再[调试 Excel 模板](../client/README.md#文件输入与导出)，检查该环境的 `requirements.txt` 是否同时包含 `openpyxl` 和 `et-xmlfile`。保留原配置，断开镜像后重跑可验证缓存复用。
- 缺包时核对包名、版本、架构、间接依赖、镜像路径和白名单摘要。超时、取消或安装失败时会清理未完成的环境。下载期间的取消在下一次读取检查时生效。
- 缓存损坏时，停止相关任务，移走对应的 `environments/<缓存键>/`，核对获准来源后重跑。不要手工修改 `venv/`、`requirements.txt` 或 `seal`。只使用目录时，移除原始 Wheel 不会撤销已有缓存。审批变化后请同步清理相应缓存或更新白名单。
