"""Prepare immutable, per-workspace wheel environments for the native runner."""

import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import sysconfig
import tempfile
import time
import zipfile
from contextlib import closing, contextmanager
from email.parser import BytesParser
from functools import lru_cache
from pathlib import Path
from urllib import request
from urllib.parse import urlsplit

from client.engine.processes import terminate


class DependencyError(RuntimeError):
    def __init__(self, code, message):
        self.code, self.message = code, message
        super().__init__(message)


def _require(condition, error, code="PERMISSION_DENIED"):
    if not condition:
        raise DependencyError(code, error)


def _name(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def _pins(specs):
    pins = {}
    for spec in specs:
        if spec["kind"] != "step":
            continue
        for item in spec.get("dependencies", []):
            name, version = item["name"], item["version"]
            _require(
                isinstance(name, str)
                and re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?", name)
                and isinstance(version, str)
                and re.fullmatch(r"[0-9][A-Za-z0-9._+!-]*", version),
                "请声明 Python 包名和精确版本。",
                "STEP_FORMAT_ERROR",
            )
            name = _name(name)
            if name in pins and pins[name] != version:
                raise DependencyError(
                    "DEPENDENCY_CONFLICT", f"{name} 版本冲突：{pins[name]} / {version}"
                )
            pins[name] = version
    return dict(sorted(pins.items()))


def _sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def venv_python(root):
    return root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _create_venv(root):
    if os.name == "nt" and Path(sys.executable).with_name("python313._pth").is_file():
        from client.engine.embedded_venv import create

        create(root)
    else:
        import venv

        # pip is provided by the engine. The worker gets no host site-packages.
        venv.EnvBuilder(with_pip=False, symlinks=os.name == "posix").create(root)


def _tree(root, remaining):
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        remaining()
        rel = path.relative_to(root).as_posix()
        if path.is_symlink() or path.is_junction():
            # CPython creates these links on POSIX. Do not follow links in wheels.
            allowed = os.name == "posix" and (
                (rel == "lib64" and path.resolve() == root / "lib")
                or (
                    path.parent == root / "bin"
                    and path.name.startswith("python")
                    and path.resolve() == Path(sys._base_executable).resolve()
                )
            )
            _require(allowed, "虚拟环境中存在异常链接。", "INTEGRITY_ERROR")
            digest.update(f"{rel} -> {os.readlink(path)}".encode())
        elif path.is_file():
            digest.update(rel.encode() + b"\0")
            digest.update(_sha(path).encode())
    return digest.hexdigest()


def _has_venv(folder):
    root = folder / "venv"
    seal, lock = folder / "seal", folder / "requirements.txt"
    return (
        not any(p.is_symlink() or p.is_junction() for p in (folder, root, seal, lock))
        and (root / "pyvenv.cfg").is_file()
        and venv_python(root).is_file()
        and seal.is_file()
        and lock.is_file()
        and seal.read_text("ascii").startswith(_sha(lock))
    )


def _verified(folder, remaining):
    root = folder / "venv"
    _require(
        _has_venv(folder)
        and (folder / "seal").read_text("ascii")
        == _sha(folder / "requirements.txt") + _tree(root, remaining),
        "依赖缓存已损坏，已阻止执行。请管理员移除该缓存后重试。",
        "INTEGRITY_ERROR",
    )
    return root


@contextmanager
def _build_lock(folder, remaining):
    # A venv cannot be relocated reliably: console scripts contain absolute
    # shebangs. Serialize creators at the final path, publishing the seal last.
    path = folder.with_suffix(".lock")
    _require(not path.is_symlink(), "虚拟环境锁不允许使用软链接。")
    with closing(sqlite3.connect(path, timeout=0.1, isolation_level=None)) as db:
        while True:
            remaining()
            try:
                db.execute("BEGIN IMMEDIATE")
                break
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                    raise
        yield


def _endpoint(base, *, simple=False):
    parts = urlsplit(base)
    _require(
        (parts.scheme == "https" or (simple and parts.scheme == "http"))
        and parts.hostname
        and parts.username is None
        and parts.password is None
        and (parts.port is None or parts.port > 0)
        and not parts.query
        and not parts.fragment,
        "请配置不含凭据、查询参数或片段的内网镜像地址。",
    )
    try:
        ip = ipaddress.ip_address(parts.hostname)
    except ValueError:
        return parts  # Domain names are resolved only when a download is needed.
    _check_address(ip)
    return parts


def _check_address(ip):
    _require(
        ip.is_private and not (ip.is_link_local or ip.is_unspecified or ip.is_reserved),
        "仅允许获准的内网镜像。",
    )


def _mirror(base):
    parts = _endpoint(base)
    addresses = socket.getaddrinfo(
        parts.hostname, parts.port or 443, type=socket.SOCK_STREAM
    )
    for record in addresses:
        _check_address(ipaddress.ip_address(record[4][0]))
    # Never follow redirects to another location or use environment proxies.
    return request.build_opener(request.ProxyHandler({}), _NoRedirect())


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise DependencyError("PERMISSION_DENIED", "依赖镜像禁止重定向。")


def _catalog(local, manifest):
    entries = {}
    if manifest is not None:
        _require(isinstance(manifest, dict) and manifest, "依赖白名单不能为空。")
        for rel, digest in manifest.items():
            leaf = Path(rel).name
            _require(
                re.fullmatch(
                    r"(?:[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*/)*[a-zA-Z0-9_][a-zA-Z0-9_.+-]*\.whl",
                    rel,
                )
                and leaf not in entries
                and isinstance(digest, str)
                and re.fullmatch("[a-f0-9]{64}", digest),
                "白名单须包含唯一的 Wheel 文件名和 SHA-256 摘要。",
            )
            entries[leaf] = (rel, digest)
    elif local:
        for file in local.glob("*.whl"):
            entries[file.name] = (file.name, None)
    return entries


def _stage(pins, wheels, local, base, manifest, remaining):
    # Stage only potentially needed distributions. pip performs version, marker,
    # Python ABI and platform resolution exclusively on these local copies.
    catalog = _catalog(local, manifest)
    pending, seen, hashes = set(pins), set(), {}
    mirror = None
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        for leaf, (rel, expected) in catalog.items():
            parts = leaf.split("-")
            if len(parts) < 5 or _name(parts[0]) != name:
                continue
            if name in pins and parts[1] != pins[name]:
                continue
            remaining()
            path = wheels / leaf
            source = local / leaf if local else None
            if source and source.is_file():
                _require(not source.is_symlink(), "不允许使用链接到目录外的轮包。")
                stream = source.open("rb")
            elif base:
                mirror = mirror or _mirror(base)
                stream = mirror.open(base + "/" + rel, timeout=min(10, remaining()))
            else:
                continue
            with stream, path.open("xb") as out:
                while chunk := stream.read(256 * 1024):
                    remaining()
                    out.write(chunk)
            actual = _sha(path)
            _require(
                not expected or actual == expected,
                f"{leaf} 摘要不符。",
                "INTEGRITY_ERROR",
            )
            hashes[actual] = leaf
            with zipfile.ZipFile(path) as z:
                info = [i for i in z.namelist() if i.endswith(".dist-info/METADATA")]
                _require(len(info) == 1, f"{leaf} 元数据无效。", "INTEGRITY_ERROR")
                meta = BytesParser().parsebytes(z.read(info[0]), headersonly=True)
                # --no-index alone does not prevent direct URL dependencies.
                for requirement in meta.get_all("Requires-Dist", []):
                    match = re.match(r"\s*([A-Za-z0-9_.-]+)", requirement)
                    _require(
                        match and "@" not in requirement,
                        f"{leaf} 包含未获准的直接引用。",
                    )
                    pending.add(_name(match[1]))
    return hashes


def _run_pip(command, temp, direct, remaining):
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"}
    }
    env["PIP_CONFIG_FILE"] = os.devnull
    env["NO_PROXY"] = "*"  # Do not inherit system proxies for the internal mirror.
    with (
        tempfile.TemporaryFile(dir=temp) as log,
        subprocess.Popen(
            command,
            cwd=temp,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            env=env,
            start_new_session=(os.name == "posix"),
        ) as proc,
    ):
        try:
            while proc.poll() is None:
                try:
                    proc.wait(timeout=min(0.15, remaining()))
                except subprocess.TimeoutExpired:
                    continue
        except BaseException:
            terminate(proc)
            raise
        if proc.returncode:
            log.seek(max(0, log.tell() - 16384))
            error = log.read().decode("utf-8", errors="replace")
            if proc.returncode == 75 or "SystemExit: 75" in error:
                raise DependencyError(
                    "PERMISSION_DENIED", "仅允许从指定内网 pip 镜像的同源地址下载。"
                )
            if "ResolutionImpossible" in error:
                raise DependencyError(
                    "DEPENDENCY_CONFLICT", "依赖版本不兼容：" + ", ".join(direct)
                )
            if "No module named pip" in error:
                raise DependencyError(
                    "DEPENDENCY_MISSING", "客户端缺少内置 pip，请修复客户端。"
                )
            if "THESE PACKAGES DO NOT MATCH THE HASHES" in error:
                raise DependencyError(
                    "INTEGRITY_ERROR", "镜像提供的文件与声明摘要不一致。"
                )
            if "CERTIFICATE_VERIFY_FAILED" in error:
                raise DependencyError(
                    "DEPENDENCY_MISSING", "内网镜像证书校验失败，请核对 WF_PIP_CERT。"
                )
            missing = "获准来源中缺少兼容依赖：" + ", ".join(direct)
            match = re.search(
                r"No matching distribution found for ([\w.+!<>=,-]+)", error
            )
            if match:
                missing += f"（{match[1]}）"
            raise DependencyError("DEPENDENCY_MISSING", missing)


def _download(temp, root, pins, index, remaining):
    try:
        import pip
    except ImportError:
        raise DependencyError(
            "DEPENDENCY_MISSING", "客户端缺少 pip，请修复客户端。"
        ) from None

    parts = _endpoint(index, simple=True)
    options = []
    if parts.scheme == "http":
        options.extend(["--trusted-host", parts.netloc])
    if cert := os.getenv("WF_PIP_CERT"):
        options.extend(["--cert", str(Path(cert).expanduser().resolve())])
    downloads = temp / "resolved"
    downloads.mkdir()
    direct = [f"{k}=={v}" for k, v in pins.items()]
    command = [
        str(venv_python(root)),
        "-I",
        "-B",
        str(Path(__file__).with_name("index_download.py").resolve()),
        str(Path(pip.__file__).resolve().parent.parent),
        index,
        "--isolated",
        "--disable-pip-version-check",
        "--no-input",
        "--no-cache-dir",
        "--retries",
        "1",
        *options,
        "download",
        "--index-url",
        index,
        "--only-binary=:all:",
        "--find-links",
        str(temp / "wheels"),
        "--dest",
        str(downloads),
        *direct,
    ]
    _run_pip(command, temp, direct, remaining)
    # Recheck the resolved closure (including direct URLs) before installation.
    # Only the staged wheels reach the offline installer.
    selected = temp / "selected"
    selected.mkdir()
    hashes = _stage(pins, selected, downloads, "", None, remaining)
    return selected, hashes


def _install(temp, root, pins, wheels, hashes, remaining):
    report = temp / "report.json"
    direct = [f"{k}=={v}" for k, v in pins.items()]
    requirements = temp / "requirements.txt"
    requirements.write_text("\n".join(direct) + "\n", encoding="ascii")
    missing = "获准来源中缺少兼容依赖：" + ", ".join(direct)
    if not hashes:
        raise DependencyError(
            "DEPENDENCY_MISSING",
            missing + "。请配置 WF_PIP_INDEX_URL 或 WF_WHEELHOUSE。",
        )
    command = [
        sys.executable,
        "-I",
        "-B",
        "-m",
        "pip",
        "--python",
        str(venv_python(root)),
        "--require-virtualenv",
        "--isolated",
        "--no-input",
        "--disable-pip-version-check",
        "--no-cache-dir",
        "install",
        "--no-index",
        "--find-links",
        str(wheels),
        "--only-binary=:all:",
        "--ignore-installed",
        "--no-compile",
        "--report",
        str(report),
        "-r",
        str(requirements),
    ]
    _run_pip(command, temp, direct, remaining)
    locked, versions = [], {}
    for entry in json.loads(report.read_text("utf-8"))["install"]:
        data = entry["metadata"]
        name, version = _name(data["name"]), data["version"]
        digest = entry["download_info"]["archive_info"]["hashes"]["sha256"]
        _require(
            digest in hashes and name not in versions,
            "依赖安装摘要不符。",
            "INTEGRITY_ERROR",
        )
        versions[name] = version
        locked.append(f"{name}=={version} --hash=sha256:{digest}")
    _require(
        pins.items() <= versions.items(), "安装版本与声明不符。", "DEPENDENCY_CONFLICT"
    )
    return sorted(locked)


def _layout(workspace, pins):
    directory = os.getenv("WF_WHEELHOUSE") if pins else None
    local = Path(directory).resolve() if directory else None
    base = os.getenv("WF_PACKAGE_INDEX", "").rstrip("/") if pins else ""
    lock = os.getenv("WF_PACKAGE_LOCK") if pins else None
    index = os.getenv("WF_PIP_INDEX_URL", "").strip() if pins else ""
    if index:
        _require(not (base or lock), "WF_PIP_INDEX_URL 不能与静态镜像或白名单混用。")
        _endpoint(index, simple=True)
    manifest = json.loads(Path(lock).read_text("utf-8")) if lock else None
    config = [
        "venv-2",
        str(Path(sys.executable).resolve()),
        str(Path(workspace).resolve()),
        sys.implementation.cache_tag,
        sys.version,
        sysconfig.get_platform(),
        pins,
        str(local),
        base,
        manifest,
        index,
        os.getenv("WF_PIP_CERT") if index else None,
    ]
    key = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()
    cache = Path(workspace).resolve() / "environments"
    _require(
        not cache.is_symlink() and not cache.is_junction(), "依赖缓存不能为软链接。"
    )
    if base:
        _require(manifest is not None, "内网镜像必须配置 WF_PACKAGE_LOCK 白名单。")
        _endpoint(base)
    return local, base, manifest, index, cache / key


@lru_cache(maxsize=1)
def _compatible_tags():
    # Use the same interpreter / platform policy as the bundled installer.
    from pip._vendor.packaging.tags import sys_tags

    return frozenset(sys_tags())


def available(workspace, specs):
    """Read-only candidate prefilter. Never resolve DNS, install or fetch files."""
    try:
        pins = _pins([specs] if isinstance(specs, dict) else specs)
        if not pins:
            return True
        local, base, manifest, index, folder = _layout(workspace, pins)
        if folder.exists():
            return _has_venv(folder)
        if index:
            # Defer actual resolution to the approved run. Never contact the
            # index just to display an AI composition candidate.
            return True

        from pip._vendor.packaging.utils import parse_wheel_filename

        missing = set(pins)
        for name in _catalog(local, manifest):
            parts = name.split("-")
            if len(parts) < 5 or pins.get(_name(parts[0])) != parts[1]:
                continue
            try:
                package, _, _, tags = parse_wheel_filename(name)
            except ValueError:
                continue
            if not tags.isdisjoint(_compatible_tags()):
                if local and (local / name).exists():
                    path = local / name
                    if (
                        not path.is_file()
                        or path.is_symlink()
                        or not zipfile.is_zipfile(path)
                    ):
                        continue
                elif not base:
                    continue
                missing.discard(package)
            if not missing:
                return True
        return False
    except (DependencyError, OSError, ValueError, KeyError, TypeError, ImportError):
        return False


def prepare(workspace, specs, *, cancelled=lambda: False):
    """Resolve all steps before the first worker starts. Return the venv root."""
    try:
        pins = _pins(specs)
        timeout = int(os.getenv("WF_DEPENDENCY_TIMEOUT", "120"))
        _require(1 <= timeout <= 3600, "依赖准备超时须在 1–3600 秒内。")
        deadline = time.monotonic() + timeout

        def remaining():
            if cancelled():
                raise DependencyError("USER_CANCELLED", "依赖准备已取消。")
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise DependencyError("TIMEOUT", "依赖准备超时。")
            return seconds

        remaining()
        local, base, manifest, index, folder = _layout(workspace, pins)
        cache = folder.parent
        cache.mkdir(mode=0o700, exist_ok=True, parents=True)
        with _build_lock(folder, remaining):
            if folder.exists() or folder.is_symlink():
                return _verified(folder, remaining)
            # A complete local wheel set must work even when the mirror is down.
            online = bool(base or index)
            for use_mirror in [False, True] if local and online else [online]:
                with tempfile.TemporaryDirectory(dir=cache, prefix="build-") as tmp:
                    temp = Path(tmp)
                    wheels = temp / "wheels"
                    wheels.mkdir()
                    hashes = _stage(
                        pins,
                        wheels,
                        local,
                        base if use_mirror else "",
                        manifest,
                        remaining,
                    )
                    folder.mkdir(mode=0o700)
                    root = folder / "venv"
                    try:
                        _create_venv(root)
                        remaining()
                        if use_mirror and index:
                            wheels, hashes = _download(
                                temp, root, pins, index, remaining
                            )
                        locked = (
                            _install(temp, root, pins, wheels, hashes, remaining)
                            if pins
                            else []
                        )
                        lock = folder / "requirements.txt"
                        lock.write_text(
                            "".join(line + "\n" for line in locked), "utf-8"
                        )
                        seal = _sha(lock) + _tree(root, remaining)
                        remaining()
                        (folder / "seal").write_text(seal, "ascii")
                        return root
                    except BaseException as exc:
                        shutil.rmtree(folder)
                        if (
                            not use_mirror
                            and online
                            and isinstance(exc, DependencyError)
                            and exc.code
                            in ("DEPENDENCY_MISSING", "DEPENDENCY_CONFLICT")
                        ):
                            continue
                        raise
    except (TimeoutError, socket.timeout):
        raise DependencyError("TIMEOUT", "下载依赖超时。") from None
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        sqlite3.Error,
        zipfile.BadZipFile,
    ):
        raise DependencyError(
            "DEPENDENCY_MISSING", "请检查获准轮包目录、白名单、镜像及本机存储空间。"
        ) from None
