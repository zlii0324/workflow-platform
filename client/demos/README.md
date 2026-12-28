# 可运行示例

登录桌面端，在本地资源页点击「载入示例」并选择一组。载入只写入当前账号的本地库。重复载入同一版本会复用现有资源，执行和上传需要另外操作。

| 示例 | 如何运行 | 预期结果 |
|---|---|---|
| [报表标题助手](title.py) | 输入 `  hello    本地工作流  `，流程先清理空白，再把英文转为大写 | 输出 `HELLO 本地工作流` |
| [批次质检助手](quality.py) | 保留默认值，良品 982 件、次品 18 件、上限 2%。在画布上可见两条流程先并行计算，再汇合判定 | 共 1,000 件，不良率 1.80%，允许 20 件次品，结论「达标」。将良品和次品改成 979 和 21，结论变为「超标」 |
| [Excel 订单汇总](excel.py) | 先运行「生成 Excel 订单样表」，再运行「Excel 订单汇总」。选刚生成的文件作输入，另选一个新文件作输出 | 5 笔订单按产品汇总成 3 类，共 16 件、76 元，含合计行 |

前两组仅使用标准库。Excel 示例在 Windows 或 macOS 上运行，首次执行需能从[内网 pip 镜像或本机轮包目录](../../docs/dependencies.md)取得 `openpyxl==3.1.5` 和间接依赖。自备订单表时，首张表前三列应依次为「产品」「数量」「金额」，金额列为每行总额，单位为元。

## 用 Windows 命令行验证

先安装[客户端 Python 依赖](../README.md#开发环境)。在仓库根目录用 PowerShell 执行，不需要启动桌面程序或服务端。命令行使用环境变量，以下命令使用独立的示例工作区。

```powershell
$py = (Resolve-Path .\client\.venv\Scripts\python.exe).Path
$env:WF_CLIENT_HOME = Join-Path $PWD 'var\demo-client'
& $py -m client.engine.cli demo title
& $py -m client.engine.cli demo quality
```

使用实际内网 Simple 地址替换下方的示例。若使用本地轮包目录，改为设置 `$env:WF_WHEELHOUSE` 即可。Excel 命令将依次生成 `orders.xlsx` 和 `summary.xlsx`，不会覆盖同名文件。

```powershell
$env:WF_PIP_INDEX_URL = 'https://pypi.intra.example/simple/'
& $py -m client.engine.cli demo excel --output .\var\demo-results
```

使用 `seed` 代替 `demo` 可只载入指定示例，无需 `--output`。命令行和桌面账号工作区相互独立。

## 验证跨端共享

在装好[两端测试依赖](../../docs/v1.2-gap-review.md#可重复的开发检查)的环境中运行根目录的 [demo.py](../../demo.py)。它会用临时服务、账号和数据目录测试上传、审核、授权、下载、在线运行与断网复跑，退出时清理临时目录。
