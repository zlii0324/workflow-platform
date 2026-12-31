# 从 Git 构建客户端安装包

先[拉取当前源码](../README.md#拉取源码)，在仓库根目录执行命令。Git 不带 `client/packages/` 缓存或 `client/out/` 安装包。构建会读取 [client/package.json](../client/package.json) 的版本号。请另行记录 Git 提交和安装包 SHA-256，方便区分同名构建。

| 版本 | 包含内容 | 首次登录 |
|---|---|---|
| 标准版，默认 | Electron 界面、Python 引擎、公共底层、SQLite、pip | 使用[独立服务端](../server/README.md)的账号。默认连接本机 8001 端口 |
| 单机版，`--standalone` | 标准版加本机服务和管理页 | `WF_URL` 留空时设置本机 `admin` 密码，默认端口 18765。指定地址时使用对应服务的账号 |

升级到支持正则条件的版本时，请更新客户端和服务端的 Python 依赖。源码运行时，在各自环境中执行 `python -m pip install -r client/requirements.txt` 和 `python -m pip install -r server/requirements.txt`，重新构建客户端并重启两端。离线打包时请刷新下方的依赖缓存，确保包含 `google-re2`。已打包的客户端需使用新构建的安装包。

## Windows x64 重新打包

### 1. 检查工具

Windows PowerShell 需要 **64 位 CPython 3.13.13**、**Go 1.24+** 和 **Node.js 24**。先确认工具都在 PATH 中。

```powershell
py -3.13 --version
go version
node --version
npm.cmd --version
```

内网构建时，将下列示例替换为实际 pip 和 npm 镜像地址，在**同一 PowerShell 窗口**完成后续操作。请勿提交真实地址或凭据。脚本运行时另用客户端的 [WF_PIP_INDEX_URL](dependencies.md#内网-pip-镜像)。

```powershell
$env:PIP_INDEX_URL = 'https://pypi.intra.example/simple/'
$env:npm_config_registry = 'https://npm.intra.example/'
```

### 2. 首次准备缓存

pip 和 npm 镜像只用于获取包依赖。**Electron 与 CPython 的运行时 ZIP 需另行准备**。先建目录，再从可信内网文件库复制下表中的两个文件到 `client/packages/downloads/` 并按表命名。保留压缩格式，打包器会校验 SHA-256。

```powershell
New-Item -ItemType Directory -Force -Path client/packages/downloads,client/packages/win-wheels | Out-Null
```

| 原始文件 | 缓存文件名 |
|---|---|
| `electron-v41.5.0-win32-x64.zip` | `electron-verified.zip` |
| `python-3.13.13-embed-amd64.zip` | `python.zip` |

如果已准备好上述文件，直接跳过下面两条命令。仅在获准访问外网的机器上可从官方地址获取。

```powershell
curl.exe -fL --retry 3 https://github.com/electron/electron/releases/download/v41.5.0/electron-v41.5.0-win32-x64.zip -o client/packages/downloads/electron-verified.zip
curl.exe -fL --retry 3 https://www.python.org/ftp/python/3.13.13/python-3.13.13-embed-amd64.zip -o client/packages/downloads/python.zip
```

在已配置内网 pip 镜像的终端下载 Windows Wheel。每个锁定的包应恰好有一个匹配文件，后续构建可复用缓存。

```powershell
py -3.13 -m pip download --only-binary=:all: --no-deps --platform win_amd64 --python-version 313 -r client/requirements.txt pip==26.1 -d client/packages/win-wheels
py -3.13 -m pip download --only-binary=:all: --no-deps --platform win_amd64 --python-version 313 -r client/packaging/requirements-windows.txt -d client/packages/build-wheels
```

第二条命令单独缓存构建工具 LIEF 0.17.6。它负责将 [多尺寸图标](../client/packaging/icons/WorkflowStudio.ico) 写入应用与安装器，不会进入客户端运行时。两种 Windows 版本都需要此缓存，使用预编译界面时也一样。

**仅单机版**还需下载服务端依赖和 Windows 的 `colorama`。

```powershell
py -3.13 -m pip download --only-binary=:all: --no-deps --platform win_amd64 --python-version 313 -r server/requirements.txt colorama==0.4.6 -d client/packages/win-wheels
```

**可选的 Excel 模板依赖**可随两种版本打包。目录存在时打包器会核对两个文件的摘要。省略此目录则需在目标机[配置业务依赖](dependencies.md#excel-模板)。

```powershell
py -3.13 -m pip download --only-binary=:all: --no-deps openpyxl==3.1.5 et_xmlfile==2.0.0 -d client/packages/excel-wheels
```

### 3. 安装界面构建依赖

沿用步骤 1 配好 npm 镜像的 PowerShell 窗口。Windows 打包使用步骤 2 下载的 Electron，npm 只需按锁文件安装构建依赖。若 npm 缓存完整，可给 `ci` 追加 `--offline`。

```powershell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
try {
    npm.cmd --prefix client ci --include=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败，请检查内网 npm 源或缓存' }
} finally {
    Remove-Item Env:ELECTRON_SKIP_BINARY_DOWNLOAD
}
```

### 4. 选择一个版本构建

在构建机上给运行打包脚本的 Python 安装图标工具。以下命令只读取本地缓存，可断网执行。

```powershell
py -3.13 -m pip install --no-index --no-deps --find-links client/packages/build-wheels -r client/packaging/requirements-windows.txt
if ($LASTEXITCODE -ne 0) { throw '请检查 Windows 构建工具缓存' }
```

标准版适合连接统一部署的服务，构建机无需安装服务端 Python 依赖。

```powershell
py -3.13 client/packaging/build.py windows --cache client/packages
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
Get-FileHash .\client\out\WorkflowStudio-0.1.0-Windows-x64.exe -Algorithm SHA256
```

单机版适合无独立服务器的离线试用。

```powershell
py -3.13 client/packaging/build.py windows --cache client/packages --standalone
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
Get-FileHash .\client\out\WorkflowStudio-0.1.0-Standalone-Windows-x64.exe -Algorithm SHA256
```

确认构建正常退出，核对脚本输出的路径和摘要。安装器按文件尾部定位并校验载荷，请勿在 EXE 尾部追加数据。

### 断网构建

可整目录复制已审核的 `client/packages/`，保留 `downloads/`、`win-wheels/`、`build-wheels/` 和选用的 `excel-wheels/`。其中不含 npm 缓存。可在同一 Git 提交上执行步骤 3 和以下命令，另备编译好的页面和许可信息。

```powershell
npm.cmd --prefix client run build
if ($LASTEXITCODE -ne 0) { throw '页面构建失败' }
$ui = 'client/packages/ui'
if (Test-Path $ui) { throw '请先移走旧 ui 缓存，避免混用版本' }
New-Item -ItemType Directory -Path "$ui/notices" -Force | Out-Null
Copy-Item client/dist "$ui/dist" -Recurse
foreach ($name in 'react','react-dom','scheduler','lucide-react','electron','undici') {
    New-Item -ItemType Directory -Path "$ui/notices/$name" | Out-Null
    Copy-Item "client/node_modules/$name/package.json","client/node_modules/$name/LICENSE*" "$ui/notices/$name/"
}
```

将含 `ui/` 的缓存带到离线构建机后，可跳过 Node.js 和步骤 3，在步骤 4 的构建命令末尾追加 `--prebuilt-ui`。此选项仅支持 Windows。修改界面、样式或前端依赖后须重新编译。不要复用历史 ZIP 里的旧界面。

## macOS arm64

使用 Apple 芯片 Mac、Homebrew CPython 3.13.13、Xcode 命令行工具和 Node.js 24。每次构建使用全新虚拟环境，打包器严格核对依赖，拒绝多余的开发工具。内网构建请预先 `export PIP_INDEX_URL` 和 `export npm_config_registry` 并赋予对应的实际地址。标准版从仓库根目录执行以下命令。

```sh
unset ELECTRON_SKIP_BINARY_DOWNLOAD
build_env="$(mktemp -d)/venv"
python3.13 -m venv "$build_env"
"$build_env/bin/python" -m pip install pip==26.1 -r client/requirements.txt
npm --prefix client ci
npm --prefix client test
"$build_env/bin/python" client/packaging/build.py mac --cache client/packages
```

单机版需在上述 `pip install` 命令末尾追加 `-r server/requirements.txt`，再给构建命令追加 `--standalone`。macOS 需要完整 Electron 运行时，请清除 `ELECTRON_SKIP_BINARY_DOWNLOAD`。产物在 `client/out/`。

## 安装与验收

- Windows 运行新生成的 EXE，按提示安装到 `%LOCALAPPDATA%\Programs\WorkflowStudio` 下的版本目录，可选创建快捷方式和立即启动。macOS 运行 PKG 后从「应用程序」打开。
- 检查 Windows 安装器、`WorkflowStudio.exe` 和新建的桌面快捷方式的图标。macOS 在签名前将 [应用图标](../client/packaging/icons/WorkflowStudio.icns) 写入应用包的 `Contents/Resources`，在 Finder 和程序坞核对显示。
- 安装版使用内置运行时，目标机无需预装 Python、Go 或 Node.js。首次启动前请按[连接说明](../client/README.md#连接服务端)配置终端。单机版保持 `WF_URL` 为空可独立建号。
- 在目标设备上核对首次安装、重装、账号登录和[助手创建、运行与共享](../README.md#登录与共享验收)。新账号首次登录应进入空的「助手库」。程序与用户数据分开保存，升级前仍应完整备份。
- 应用资源目录中有 `components.json`、`licenses/` 与包元数据。当前 Windows 安装器未使用企业证书签名，macOS 应用仅本地临时签名，安装包未经 Developer ID 签名和公证。受管终端需按组织要求验收。
