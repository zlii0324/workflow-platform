"""Build from a clean CPython 3.13 environment and pinned desktop dependencies."""

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import plistlib
import shutil
import struct
import subprocess
import sys
import sysconfig
import tempfile
import zipfile
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[1]
ROOT = CLIENT.parent
OUT = CLIENT / "out"
VERSION = json.loads((CLIENT / "package.json").read_bytes())["version"]
IDENTIFIER = "com.workflowstudio.desktop"
ICONS = CLIENT / "packaging/icons"
EXCLUDE = shutil.ignore_patterns(
    "__pycache__", "*.pyc", "test", "tests", "sitecustomize.py", ".DS_Store",
    "opencode", "opencode.exe", "opencode.json", "opencode.jsonc",
)

# Only include runtime sources. In particular never walk client/ recursively:
# it also contains build output, virtual environments and the download cache.
CLIENT_SOURCES = (
    "client/__init__.py",
    "client/engine/*.py",
    "client/demos/*.py",
    "client/migration/client.sql",
    "client/migration/client_v12_publisher.sql",
    "client/migration/client_v12_categories.sql",
    "shared/*.py",
)
SERVER_SOURCES = (
    "server/__init__.py",
    "server/app.py",
    "server/standalone.py",
    "server/migration/server.sql",
    "server/migration/server_v12_accounts.sql",
    "server/router/admin.html",
    *(
        f"server/{part}/*.py"
        for part in ("database", "repository", "router", "schema", "service")
    ),
)


def runtime_sources(standalone):
    for pattern in CLIENT_SOURCES + (SERVER_SOURCES if standalone else ()):
        sources = sorted(ROOT.glob(pattern))
        if not sources:
            raise FileNotFoundError(pattern)
        for source in sources:
            if not source.is_file() or source.is_symlink():
                raise ValueError(f"Invalid runtime source: {source}")
            yield source


def requirements(standalone, *, windows=False):
    manifests = [CLIENT / "requirements.txt"]
    if standalone:
        manifests.append(ROOT / "server/requirements.txt")
    pins = {"pip": "26.1"}
    if windows and standalone:
        pins["colorama"] = "0.4.6"  # Windows dependency of Click
    for manifest in manifests:
        for line in manifest.read_text("utf-8").splitlines():
            line = line.partition("#")[0].strip()
            if not line:
                continue
            name, version = line.split("==")
            name = name.lower().replace("_", "-")
            if pins.setdefault(name, version) != version:
                raise ValueError(f"Conflicting runtime requirement: {line}")
    return [f"{name}=={version}" for name, version in pins.items()]


def package_path(target, standalone):
    variant = "-Standalone" if standalone else ""
    return OUT / f"WorkflowStudio-{VERSION}{variant}-{target}"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


EXCEL_WHEELS = {
    "et_xmlfile-2.0.0-py3-none-any.whl": "7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa",
    "openpyxl-3.1.5-py2.py3-none-any.whl": "5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2",
}


def compiled_ui_exists(ui):
    return all(
        (ui / "dist" / filename).is_file()
        for filename in ("index.html", "graph.cjs", "llm-agent.cjs")
    )


def common(resources, site, target, cache, ui=CLIENT, *, standalone=False):
    if not compiled_ui_exists(ui):
        raise ValueError("Missing compiled UI, graph.cjs or llm-agent.cjs. Run npm run build first.")
    app = resources / "app"
    app.mkdir()
    (resources / "default_app.asar").unlink(missing_ok=True)
    shutil.copytree(ui / "dist", app / "dist", ignore=EXCLUDE)
    # The prebuilt agent includes its own network library, even in an offline kit.
    (app / "dist/llm-agent.cjs").rename(app / "llm-agent.cjs")
    shutil.copy2(CLIENT / "settings.example.env", app)
    for name in (
        "main.cjs",
        "reader.cjs",
        "local-settings.cjs",
        "ai-settings.cjs",
        "chat-store.cjs",
        "ai-revision.cjs",
        "candidate-shapes.cjs",
        "mcp-service.cjs",
        "mcp-tools.cjs",
        "mcp-transport.cjs",
        "residents.cjs",
        "opencode-cli.cjs",
        "opencode-config.cjs",
        "llm.cjs",
        "prompts.cjs",
        "preload.cjs",
        "workspace.cjs",
    ):
        shutil.copy2(CLIENT / name, app)
    (app / "package.json").write_text(
        json.dumps(
            {
                "name": "workflow-studio",
                "productName": "WorkflowStudio",
                "version": VERSION,
                "main": "main.cjs",
                "workflowStandalone": standalone,
            }
        )
    )
    for source in runtime_sources(standalone):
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
    wheels = cache / "excel-wheels"
    if wheels.is_dir():
        target_dir = resources / "excel-wheels"
        target_dir.mkdir()
        for name, expected in EXCEL_WHEELS.items():
            if digest(wheels / name) != expected:
                raise ValueError(f"Invalid Excel wheel: {name}")
            shutil.copyfile(wheels / name, target_dir / name)
            package, version, _ = name.split("-", 2)
            records.append(
                dict(name=package, version=version, wheel=name, sha256=expected)
            )
    else:
        print(
            "Excel wheels not bundled. Configure WF_WHEELHOUSE for the Excel template."
        )
    modules = ui / ("node_modules" if ui == CLIENT else "notices")
    licenses = resources / "licenses"
    licenses.mkdir()
    for module in ("react", "react-dom", "scheduler", "lucide-react", "electron", "undici"):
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


def mac_runtime(runtime, standalone):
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
    expected = {line.lower().replace("_", "-") for line in requirements(standalone)}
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
        "import sys,ssl,sqlite3,cryptography,pip,sqlalchemy,jsonschema,psutil,re2;"
        "assert sys.prefix == sys.argv[1];"
        + ("import flask,waitress,dotenv" if standalone else ""),
        runtime,
        env={"PATH": "/usr/bin:/bin"},
    )
    return site


def mac(work, cache, *, standalone=False):
    target = "macOS-" + platform.machine()
    electron = CLIENT / "node_modules/electron/dist"
    app = work / "Applications/WorkflowStudio.app"
    shutil.copytree(electron / "Electron.app", app, symlinks=True)
    contents = app / "Contents"
    (contents / "MacOS/Electron").rename(contents / "MacOS/WorkflowStudio")
    plist = contents / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    info.pop("ElectronAsarIntegrity", None)
    info.pop("CFBundleIconName", None)
    info.update(
        CFBundleName="WorkflowStudio",
        CFBundleDisplayName="WorkflowStudio",
        CFBundleExecutable="WorkflowStudio",
        CFBundleIdentifier=IDENTIFIER,
        CFBundleIconFile="WorkflowStudio.icns",
        CFBundleVersion=VERSION,
        CFBundleShortVersionString=VERSION,
    )
    plist.write_bytes(plistlib.dumps(info))
    resources = contents / "Resources"
    shutil.copy2(ICONS / info["CFBundleIconFile"], resources)
    shutil.copy2(electron / "LICENSES.chromium.html", resources)
    site = mac_runtime(resources / "runtime", standalone)
    common(resources, site, target, cache, standalone=standalone)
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
        "client.engine.cli",
        "demo",
        cwd=resources / "backend",
        env={"PATH": "/usr/bin:/bin", "WF_CLIENT_HOME": str(work / "check")},
    )
    package = package_path(f"{target}.pkg", standalone)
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


def windows_icon(exe):
    """Set the shell icon before packaging the app or appending the setup ZIP."""
    try:
        from lief import PE
    except ImportError as exc:
        raise RuntimeError(
            "Windows packaging needs LIEF. See docs/installation.md for offline setup."
        ) from exc

    ico = (ICONS / "WorkflowStudio.ico").read_bytes()
    reserved, kind, count = struct.unpack_from("<HHH", ico)
    if reserved or kind != 1 or not count:
        raise ValueError("Invalid WorkflowStudio.ico")
    binary = PE.parse(exe)
    if not binary or binary.has_signatures:
        raise ValueError(f"Expected an unsigned PE file before branding: {exe.name}")
    root = binary.resources if binary.has_resources else binary.set_resources(PE.ResourceDirectory())
    # Retain Electron's manifest, version and cursor resources. Replace only
    # RT_ICON (3) and RT_GROUP_ICON (14), or add both to the Go installer.
    for key in (3, 14):
        if any(node.id == key for node in root.childs):
            root.delete_child(key)
    icons = root.add_child(PE.ResourceDirectory(3))
    groups = root.add_child(PE.ResourceDirectory(14))

    def add(parent, index, content):
        data = PE.ResourceData(list(content))
        data.id = 1033  # Same language as the original Electron icon.
        parent.add_child(PE.ResourceDirectory(index)).add_child(data)

    group = bytearray(ico[:6])
    frames = []
    for index in range(1, count + 1):
        start = 6 + (index - 1) * 16
        size, offset = struct.unpack_from("<II", ico, start + 8)
        if not size or offset + size > len(ico):
            raise ValueError("Truncated WorkflowStudio.ico")
        frames.append(ico[offset : offset + size])
        add(icons, index, frames[-1])
        # In the PE group, a 16-bit resource ID replaces each ICO file offset.
        group.extend(ico[start : start + 12] + struct.pack("<H", index))
    add(groups, 1, group)
    config = PE.Builder.config_t()
    config.debug = config.load_configuration = config.tls = config.relocations = False
    binary.optional_header.checksum = 0
    output = exe.with_suffix(".branded.exe")
    binary.write(output, config)
    check = PE.parse(output)
    if not check or not check.has_resources or [
        bytes(icon.pixels) for icon in check.resources_manager.icons
    ] != frames:
        raise ValueError(f"Failed to embed the application icon in {exe.name}")
    output.replace(exe)


def windows(work, cache, ui=CLIENT, *, standalone=False):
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
    application = (folder / "electron.exe").rename(folder / "WorkflowStudio.exe")
    windows_icon(application)
    resources = folder / "resources"
    runtime = resources / "runtime"
    with zipfile.ZipFile(embedded) as archive:
        archive.extractall(runtime)
    (runtime / "python313._pth").write_text(
        "python313.zip\n.\nLib/site-packages\n../backend\nimport site\n"
    )
    site = runtime / "Lib/site-packages"
    for requirement in requirements(standalone, windows=True):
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
    common(resources, site, "windows-x64", cache, ui, standalone=standalone)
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
        CLIENT / "packaging/setup.go",
        env={
            **os.environ,
            "GOOS": "windows",
            "GOARCH": "amd64",
            "CGO_ENABLED": "0",
            "GOCACHE": str(OUT / "go-cache"),
        },
    )
    windows_icon(stub)
    with stub.open("ab") as dest, payload.open("rb") as source:
        shutil.copyfileobj(source, dest)
    with zipfile.ZipFile(stub) as archive:
        files = set(archive.namelist())
        if (
            archive.testzip()
            or "resources/backend/client/engine/cli.py" not in files
            or "resources/app/dist/index.html" not in files
            or "resources/app/dist/graph.cjs" not in files
            or "resources/app/llm-agent.cjs" not in files
            or ("resources/backend/server/app.py" in files) != standalone
        ):
            raise ValueError("Damaged installer")
    package = package_path("Windows-x64.exe", standalone)
    stub.replace(package)
    return package


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("platform", choices=["mac", "windows"])
    parser.add_argument("--cache", type=Path, default=CLIENT / "packages")
    parser.add_argument(
        "--standalone",
        action="store_true",
        help="Include a private local server for standalone use.",
    )
    parser.add_argument(
        "--prebuilt-ui",
        action="store_true",
        help="Package Windows with the offline kit's compiled UI and license metadata.",
    )
    args = parser.parse_args()
    if sys.version_info[:3] != (3, 13, 13):
        raise ValueError("CPython 3.13.13 required")
    OUT.mkdir(exist_ok=True)
    ui = CLIENT
    if args.prebuilt_ui:
        if args.platform != "windows":
            parser.error("--prebuilt-ui supports Windows only")
        ui = args.cache.resolve() / "ui"
        if not compiled_ui_exists(ui) or not (ui / "notices").is_dir():
            parser.error("Incomplete offline UI. Check --cache and the kit manifest.")
    else:
        run(shutil.which("npm") or "npm", "run", "build", cwd=CLIENT)
    with tempfile.TemporaryDirectory(dir=OUT) as temp:
        path = (
            mac(Path(temp), args.cache.resolve(), standalone=args.standalone)
            if args.platform == "mac"
            else windows(
                Path(temp), args.cache.resolve(), ui, standalone=args.standalone
            )
        )
        print(digest(path), path)
