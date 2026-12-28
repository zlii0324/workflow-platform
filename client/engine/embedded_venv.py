"""Create a step venv from the bundled Windows CPython 3.13 embeddable build."""

import shutil
import sys
from pathlib import Path


def create(folder: Path) -> None:
    """Populate an empty environment without modifying the base runtime."""
    runtime = Path(sys.executable).resolve().parent
    for name in ("python.exe", "python313.dll", "python313.zip", "python313._pth"):
        if not (runtime / name).is_file():
            raise FileNotFoundError(f"内置 Python 运行时不完整，缺少 {name}")

    folder = Path(folder)
    if folder.is_symlink() or folder.is_junction():
        raise ValueError("虚拟环境目录不能是链接")
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(folder.iterdir()):
        raise FileExistsError("创建虚拟环境需要空目录")

    scripts = folder / "Scripts"
    scripts.mkdir()
    (folder / "Lib" / "site-packages").mkdir(parents=True)

    # CPython checks the path file beside its loaded DLL before the executable.
    # A private DLL keeps the desktop runtime's backend and site-packages out.
    shutil.copyfile(runtime / "python.exe", scripts / "python.exe")
    for dll in runtime.glob("*.dll"):
        shutil.copyfile(dll, scripts / dll.name)

    library = runtime
    if "#" in str(runtime):
        # A hash starts a comment in ._pth, even within an absolute pathname.
        for source in [runtime / "python313.zip", *runtime.glob("*.pyd")]:
            shutil.copyfile(source, scripts / source.name)
        library = Path(".")

    (folder / "pyvenv.cfg").write_text(
        f"home = {runtime}\n"
        "include-system-site-packages = false\n"
        f"version = {sys.version.split()[0]}\n"
        f"executable = {runtime / 'python.exe'}\n",
        encoding="utf-8",
    )
    # site applies pyvenv.cfg to sys.prefix on CPython 3.13. Only the base
    # runtime is absolute: the environment may move after installation.
    (scripts / "python313._pth").write_text(
        f"{library / 'python313.zip'}\n{library}\n"
        "../Lib/site-packages\nimport site\n",
        encoding="utf-8",
    )
