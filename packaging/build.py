"""Build from a clean CPython 3.13 environment and pinned desktop dependencies."""

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import plistlib
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "desktop"
OUT = ROOT / "dist"
VERSION = json.loads((DESKTOP / "package.json").read_bytes())["version"]
IDENTIFIER = "com.workflowstudio.desktop"
EXCLUDE = shutil.ignore_patterns(
    "__pycache__", "*.pyc", "test", "tests", "sitecustomize.py", ".DS_Store"
)
REQUIREMENTS = (ROOT / "requirements.txt").read_text().splitlines() + ["pip==26.1"]


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def common(resources, site, target):
    app = resources / "app"
    app.mkdir()
    (resources / "default_app.asar").unlink(missing_ok=True)
    shutil.copytree(DESKTOP / "dist", app / "dist", ignore=EXCLUDE)
    shutil.copy2(DESKTOP / "settings.example.env", app)
    for name in ("main.cjs", "llm.cjs", "preload.cjs", "workspace.cjs"):
        shutil.copy2(DESKTOP / name, app)
    (app / "package.json").write_text(
        json.dumps(
            {
                "name": "workflow-studio",
                "productName": "WorkflowStudio",
                "version": VERSION,
                "main": "main.cjs",
            }
        )
    )
    for group in ("client", "server", "shared"):
        for source in (ROOT / group).rglob("*"):
            if source.suffix in (".py", ".sql", ".html") and not source.is_symlink():
                dst = resources / "backend" / source.relative_to(ROOT)
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, dst)
    records = []
    for dist in importlib.metadata.distributions(path=[str(site)]):
        records.append(
            dict(
                name=dist.name,
                version=dist.version,
                license=dist.metadata.get("License-Expression")
                or dist.metadata.get("License", "see package metadata")[:150],
            )
        )
    modules = DESKTOP / "node_modules"
    licenses = resources / "licenses"
    licenses.mkdir()
    for module in ("react", "react-dom", "scheduler", "lucide-react", "electron"):
        folder = modules / module
        package = json.loads((folder / "package.json").read_bytes())
        records.append(
            dict(
                name=module, version=package["version"], license=package.get("license")
            )
        )
        for file in folder.glob("LICENSE*"):
            shutil.copy2(file, licenses / (module + "-" + file.name))
    records.append(dict(name="CPython", version="3.13.13", license="PSF-2.0"))
    (resources / "components.json").write_text(
        json.dumps(
            {
                "target": target,
                "version": VERSION,
                "components": records,
                "native": {
                    f.name: digest(f)
                    for f in sorted((resources / "runtime").rglob("*"))
                    if f.suffix in (".dll", ".dylib") or f.name == "Python"
                },
            },
            indent=2,
        )
    )


def mac_runtime(runtime):
    base = Path(sys.base_prefix)
    std = runtime / "lib/python3.13"

    # Homebrew's site-packages is a link to the host. Never follow it.
    def ignore(path, names):
        return set(EXCLUDE(path, names)) | {
            "site-packages",
            "idlelib",
            "ensurepip",
            "tkinter",
            "turtledemo",
        }

    shutil.copytree(base / "lib/python3.13", std, ignore=ignore)
    site = std / "site-packages"
    source = Path(sysconfig.get_path("purelib"))
    expected = {line.lower().replace("_", "-") for line in REQUIREMENTS}
    installed = {
        f"{d.name}=={d.version}".lower().replace("_", "-")
        for d in importlib.metadata.distributions(path=[str(source)])
    }
    if installed != expected:
        raise ValueError(f"Please use a clean build venv: {installed ^ expected}")
    shutil.copytree(source, site, ignore=EXCLUDE)
    python = runtime / "bin/python3.13"
    python.parent.mkdir()
    shutil.copy2(base / "Resources/Python.app/Contents/MacOS/Python", python)
    shutil.copy2(base / "Python", runtime / "Python")
    queue = [python, runtime / "Python", *runtime.rglob("*.so")]
    # Resolve all non-system absolute dylib references relative to each loader.
    for binary in queue:
        binary.chmod(0o755)
        links = subprocess.check_output(
            ["otool", "-L", binary], text=True
        ).splitlines()[1:]
        changes = []
        for line in links:
            if "compatibility version" not in line:
                continue
            ref = line.strip().split(" (compatibility")[0]
            if ref.startswith(("/usr/lib/", "/System/", "@")):
                continue
            lib = Path(ref)
            dest = runtime / ("Python" if lib.name == "Python" else "lib/" + lib.name)
            if dest == binary:
                changes.extend(["-id", "@rpath/" + lib.name])
                continue
            if not dest.exists():
                shutil.copy2(lib, dest)
                queue.append(dest)
            changes.extend(
                ["-change", ref, "@loader_path/" + os.path.relpath(dest, binary.parent)]
            )
        if changes:
            run("install_name_tool", *changes, binary)
        run("codesign", "--force", "--sign", "-", binary, stderr=subprocess.PIPE)
    report = subprocess.check_output(["otool", "-L", *queue], text=True)
    if any(
        line.lstrip().startswith(("/opt/", "/usr/local/", "/Users/"))
        for line in report.splitlines()
        if "compatibility version" in line
    ):
        raise ValueError("External runtime dependency")
    run(
        python,
        "-I",
        "-B",
        "-c",
        "import sys,ssl,sqlite3,cryptography,pip,sqlalchemy,flask,jsonschema,psutil;print(sys.prefix,sys.path,sqlite3.sqlite_version);assert sys.prefix==sys.argv[1]",
        runtime,
        env={"PATH": "/usr/bin:/bin"},
    )
    return site


def mac(work):
    target = "macOS-" + platform.machine()
    electron = DESKTOP / "node_modules/electron/dist"
    app = work / "Applications/WorkflowStudio.app"
    shutil.copytree(electron / "Electron.app", app, symlinks=True)
    contents = app / "Contents"
    (contents / "MacOS/Electron").rename(contents / "MacOS/WorkflowStudio")
    plist = contents / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    info.pop("ElectronAsarIntegrity", None)
    info.update(
        CFBundleName="WorkflowStudio",
        CFBundleDisplayName="WorkflowStudio",
        CFBundleExecutable="WorkflowStudio",
        CFBundleIdentifier=IDENTIFIER,
        CFBundleVersion=VERSION,
        CFBundleShortVersionString=VERSION,
    )
    plist.write_bytes(plistlib.dumps(info))
    resources = contents / "Resources"
    shutil.copy2(electron / "LICENSES.chromium.html", resources)
    site = mac_runtime(resources / "runtime")
    common(resources, site, target)
    for lib in ("sqlite", "mpdecimal", "xz", "openssl@3"):
        path = Path("/opt/homebrew/opt") / lib
        for pattern in ("LICENSE*", "COPYING*"):
            for name in path.glob(pattern):
                if name.is_file():
                    shutil.copy2(name, resources / "licenses" / (lib + "-" + name.name))
    run("codesign", "--force", "--deep", "--sign", "-", app)
    run("codesign", "--verify", "--deep", "--strict", app)
    run(
        resources / "runtime/bin/python3.13",
        "-E",
        "-s",
        "-B",
        "-m",
        "client.cli",
        "demo",
        cwd=resources / "backend",
        env={"PATH": "/usr/bin:/bin", "WF_CLIENT_HOME": str(work / "check")},
    )
    package = OUT / f"WorkflowStudio-{VERSION}-{target}.pkg"
    run(
        "pkgbuild",
        "--component",
        app,
        "--identifier",
        IDENTIFIER,
        "--version",
        VERSION,
        "--install-location",
        "/Applications",
        package,
    )
    return package


def windows(work, cache):
    electron = cache / "downloads/electron-verified.zip"
    embedded = cache / "downloads/python.zip"
    if (
        digest(electron)
        != "80ca17147647872ddf2c5322e7aad198b67ab179954998eebc295316861ecd51"
    ):
        raise ValueError("Unexpected Electron 41.5.0 win32-x64 archive")
    if (
        digest(embedded)
        != "8766a8775746235e23cf5aee5027ab1060bb981d93110577adcf3508aa0cbd55"
    ):
        raise ValueError("Unexpected CPython 3.13.13 embed-amd64 archive")
    folder = work / "win"
    with zipfile.ZipFile(electron) as archive:
        archive.extractall(folder)
    (folder / "electron.exe").rename(folder / "WorkflowStudio.exe")
    resources = folder / "resources"
    runtime = resources / "runtime"
    with zipfile.ZipFile(embedded) as archive:
        archive.extractall(runtime)
    (runtime / "python313._pth").write_text(
        "python313.zip\n.\nLib/site-packages\n../backend\nimport site\n"
    )
    site = runtime / "Lib/site-packages"
    for requirement in [*REQUIREMENTS, "colorama==0.4.6"]:
        name, version = requirement.split("==")
        wheels = list(
            (cache / "win-wheels").glob(
                name.replace("-", "_") + "-" + version + "-*.whl"
            )
        )
        if len(wheels) != 1:
            raise ValueError("Missing or ambiguous wheel " + requirement)
        with zipfile.ZipFile(wheels[0]) as wheel:
            wheel.extractall(site)
    common(resources, site, "windows-x64")
    payload = Path(shutil.make_archive(str(work / "payload"), "zip", folder))
    sha = digest(payload)
    size = payload.stat().st_size
    stub = work / "setup.exe"
    flags = (
        f"-s -w -H=windowsgui -X main.payloadSHA256={sha} -X main.payloadBytes={size}"
    )
    run(
        "go",
        "build",
        "-trimpath",
        "-ldflags",
        flags,
        "-o",
        stub,
        ROOT / "packaging/setup.go",
        env={
            **os.environ,
            "GOOS": "windows",
            "GOARCH": "amd64",
            "CGO_ENABLED": "0",
            "GOCACHE": str(OUT / "go-cache"),
        },
    )
    with stub.open("ab") as dest, payload.open("rb") as source:
        shutil.copyfileobj(source, dest)
    with zipfile.ZipFile(stub) as archive:
        if (
            archive.testzip()
            or "resources/backend/client/cli.py" not in archive.namelist()
        ):
            raise ValueError("Damaged installer")
    package = OUT / f"WorkflowStudio-{VERSION}-Windows-x64.exe"
    stub.replace(package)
    return package


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("platform", choices=["mac", "windows"])
    parser.add_argument("--cache", type=Path, default=ROOT.parent / "packages")
    args = parser.parse_args()
    if sys.version_info[:3] != (3, 13, 13):
        raise ValueError("CPython 3.13.13 required")
    OUT.mkdir(exist_ok=True)
    run("npm", "run", "build", cwd=DESKTOP)
    with tempfile.TemporaryDirectory(dir=OUT) as temp:
        path = (
            mac(Path(temp))
            if args.platform == "mac"
            else windows(Path(temp), args.cache.resolve())
        )
        print(digest(path), path)
