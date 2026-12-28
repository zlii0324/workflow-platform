# 独立安装与首次使用

构建版本使用桌面项目的版本号。两个包均内置 Electron、Python 3.13.13、SQLite、pip 和本机服务，基础启动无需联网或预装 Python、Node.js、MySQL。安装包不含开发库、业务脚本、开发密码或 API Key。

| 系统 | 交付物 | 程序与用户数据 |
|---|---|---|
| macOS，Apple 芯片 | `WorkflowStudio-0.1.0-macOS-arm64.pkg` | 应用位于 `/Applications/WorkflowStudio.app`。数据位于 `~/Library/Application Support/WorkflowStudio`。 |
| Windows x64 | `WorkflowStudio-0.1.0-Windows-x64.exe` | 确认后安装到当前用户的 `%LOCALAPPDATA%\Programs\WorkflowStudio` 版本目录，数据位于 `%LOCALAPPDATA%\WorkflowStudio`。可选择创建桌面快捷方式。 |

本次为开发测试包。macOS 应用采用本地临时签名，安装包未用 Developer ID 签名或公证。Windows 程序未使用企业证书签名。受管终端应按组织要求审批。macOS 已验证包内容、内置解释器、SQLite、离线安装依赖、调试和本机服务。Windows 已交叉编译及校验内嵌文件和摘要。两种系统的原生安装流程及完整图形交互仍需在目标设备上验收。

## 首次登录

1. 打开应用，首次使用设置本机 `admin` 密码。再次启动请使用相同账号登录。默认服务只监听本机 `127.0.0.1:18765`，退出整个应用后停止。
2. 登录后选择侧栏「管理后台」，用管理员账号登录管理页。先建一级和二级部门，再在「用户管理」创建用户并分配部门。
3. 返回客户端，选择「载入示例」。用「报表标题助手」验证运行，或新建步骤、流程和助手。调试不会发布版本。编辑时可直接切换侧栏，有尚未写入的修改会先确认并保存草稿。
4. 选择「本机配置」定位 `settings.env`。可配置 [模型及提示词](llm.md) 和 [依赖来源](dependencies.md)，保存后重启应用。默认离线 Wheel 目录为用户数据目录下的 `wheelhouse`。请只放入审核过的二进制包。

每台机器默认拥有独立的账号库和共享库。多台设备共用时，在客户端 `settings.env` 指定同一 `WF_URL` 和独立核对的 `WF_PUBLIC_KEY`。远端地址使用 HTTPS，配置后客户端不启动本机服务器，使用远端账号。工作区按服务器地址和用户 UUID 隔离，切换地址不会迁移历史内容。可通过 `WF_CONFIG` 指向受管配置文件。

## 内网离线重打 Windows 包

解压内网测试包后从 `WorkflowStudio` 目录执行。使用 CPython 3.13.13 和 Go 1.24 或更新版本即可，构建工具需自行从内网软件源安装。

```powershell
py -3.13 packaging/build.py windows --cache packages --prebuilt-ui
```

此选项读取 `packages/ui` 的已编译页面和许可信息，重新收录 Python、Electron 主进程和提示词源码。修改 React、样式或前端依赖后应重新编译页面，详见 [README](../README.md)。普通 Git 检出不含离线缓存。不要直接给已拼接的 EXE 追加数据，安装器根据文件尾部定位并校验载荷。

如需从零准备 Excel 模板的离线依赖，可在有获准包源的环境执行以下命令，再将该目录带入构建环境。若使用 `--cache packages`，目标目录相应改为 `packages/excel-wheels`。

```sh
python3.13 -m pip download --only-binary=:all: --no-deps -d ../packages/excel-wheels openpyxl==3.1.5 et_xmlfile==2.0.0
```

目录存在时构建脚本会核对这两个文件的 SHA-256，缺失或不符会停止。目录不存在时可构建基础版，运行模板需单独配置业务包源。

## 从源码准备构建环境

使用 Apple 芯片 Mac、Homebrew CPython 3.13.13、Xcode 命令行工具、Node.js 和 Go 1.24 以上。请用干净虚拟环境构建，避免将开发工具打进客户端。运行临时目录独立于源码，最终文件位于项目的 `dist` 目录。

```sh
python3.13 -m venv .localenv
.localenv/bin/python -m pip install pip==26.1 -r requirements.txt
(cd desktop && npm ci && npm test)
.localenv/bin/python packaging/build.py mac
```

Windows 交叉构建需要 Electron 41.5.0 x64、官方 CPython 3.13.13 x64 嵌入版和对应的 Wheel。脚本在解压前核对两个运行时的 SHA-256。打包器只收录所列依赖，安装器校验嵌入的 ZIP 后在临时目录展开，再切换到按摘要命名的版本目录。已安装的相同版本会再次校验，用户数据与程序分开存放。

```sh
mkdir -p ../packages/downloads ../packages/win-wheels
curl -fL --retry 3 https://github.com/electron/electron/releases/download/v41.5.0/electron-v41.5.0-win32-x64.zip -o ../packages/downloads/electron-verified.zip
curl -fL --retry 3 https://www.python.org/ftp/python/3.13.13/python-3.13.13-embed-amd64.zip -o ../packages/downloads/python.zip
.localenv/bin/python -m pip download --only-binary=:all: --no-deps --platform win_amd64 --python-version 313 -r requirements.txt pip==26.1 colorama==0.4.6 -d ../packages/win-wheels
.localenv/bin/python packaging/build.py windows
```

构建内容的版本、主要组件和许可信息保存在应用资源目录的 `components.json`、`licenses` 和各包的元数据中。组件清单可用于核查，完整供应链审计、正式签名、升级备份和回滚演练仍需在正式发布前完成。
