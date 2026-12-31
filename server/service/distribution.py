"""Export reviewed manifests from a single authorization snapshot. No imports of client workers."""

import base64
import hashlib
import io
import logging
import threading
from logging.handlers import RotatingFileHandler
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import insert

from server.database.oceanbase import db_error_code
from server.service.platform import allow
from shared.database import now, uid
from shared.files import publish
from shared.protocol import canonical, digest, ensure, key


_log_lock = threading.Lock()


def record_failure(home, exc):
    """A bounded, sanitized trail also available to standalone installations."""
    log = logging.getLogger(__name__)
    log.error(exc.diagnostic)
    with _log_lock:
        try:
            folder = home / "logs"
            folder.mkdir(mode=0o700, exist_ok=True)
            file = folder / "downloads.log"
            if folder.is_symlink() or folder.is_junction() or file.is_symlink():
                return
            handler = RotatingFileHandler(
                file, maxBytes=1024 * 1024, backupCount=3, encoding="utf-8"
            )
            try:
                entry = log.makeRecord(
                    log.name, logging.ERROR, "", 0, exc.diagnostic, (), None
                )
                handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
                handler.handle(entry)
            finally:
                handler.close()
        except OSError:
            # A full disk must not hide the initial storage failure.
            log.warning("Unable to persist download diagnostics")


class PackageError(Exception):
    """Public, correlated package errors without internal paths or ticket values."""

    def __init__(self, code, msg, distribution, exc=None, status=503):
        self.code = code
        self.reference = uid()[:12]
        self.status = status
        cause = type(exc).__name__ if exc else "checksum"
        # Keep only project module names and line numbers. Do not log local
        # variables, source lines, request data, filesystem paths or SQL.
        frames = []
        trace = getattr(exc, "__traceback__", None)
        while trace:
            module = trace.tb_frame.f_globals.get("__name__", "")
            if module.startswith(("server.", "shared.")):
                frames.append(f"{module}:{trace.tb_lineno}")
            trace = trace.tb_next
        self.diagnostic = (
            f"package failure code={code} ref={self.reference} distribution={distribution} "
            f"cause={cause} errno={getattr(exc, 'errno', None)} "
            f"source={','.join(frames[-5:]) or '-'}"
        )
        if code == "PACKAGE_DB":
            self.diagnostic += f" db_code={db_error_code(exc)}"
        super().__init__(f"{msg}（{code} · {self.reference}）")


def signing_key(home):
    f = home / "signing.key"
    if not f.exists():
        k = Ed25519PrivateKey.generate()
        publish(f, k.private_bytes_raw())
    return Ed25519PrivateKey.from_private_bytes(f.read_bytes())


def signed(k, body):
    return dict(body=body, signature=base64.b64encode(k.sign(canonical(body))).decode())


def manifest(platform, vid, items, paths):
    return dict(
        account=platform.user.user_uuid,
        root=list(key(items[vid][1])),
        entries=[x for x, y in items.values()],
        paths=paths,
    )


def permit(platform, vid, k):
    items, paths, limit = platform.snapshot(vid)
    scope = manifest(platform, vid, items, paths)
    claims = dict(
        permit_uuid=uid(),
        scope_hash=digest(scope),
        checked_at=now(),
        valid_until=now(limit) if limit else None,
        execution_uuid=None if limit else uid(),
        policy_mode="offline" if limit else "online_only",
    )
    platform.r.add(
        "permit_issue", user_id=platform.user.id, root_version_id=vid, **claims
    )
    return signed(k, dict(**claims, scope=scope))


def prepare(platform, vid, k, home, ttl, retention, *, direct=False):
    items, paths, _ = platform.snapshot(vid)
    mid = uid()
    body = manifest(platform, vid, items, paths)
    blob = io.BytesIO()
    total = 0
    with zipfile.ZipFile(blob, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", canonical(signed(k, body)))
        for idx, (_, spec) in enumerate(items.values()):
            spec = dict(spec)
            code = spec.pop("code", None)
            data = canonical(spec)
            total += len(data) + (len(code.encode()) if code is not None else 0)
            ensure(total <= 100 * 1024**2, "包超过 100 MB")
            z.writestr(f"{idx}/spec.json", data)
            if code is not None:
                z.writestr(f"{idx}/main.py", code)
                z.writestr(
                    f"{idx}/requirements.txt",
                    "".join(
                        d["name"] + "==" + d["version"] + "\n"
                        for d in spec.get("dependencies", [])
                    ),
                )
    r = platform.r
    payload = blob.getvalue()
    package = None if direct else mid + ".zip"
    expires = now(retention)
    user = platform.user
    r.add(
        "distribution",
        id=mid,
        request_uuid=uid(),
        user_id=user.id,
        root_version_id=vid,
        status="ready",
        authorized_at=now(),
        expires_at=expires,
        package_key=package,
        package_hash=hashlib.sha256(payload).hexdigest(),
    )
    # Insert each set in dependency order, without a network round trip per node.
    r.s.execute(
        insert(r.t["t_distribution_item"]),
        [dict(distribution_id=mid, version_id=i, content_hash=entry["hash"])
         for i, (entry, _) in items.items()],
    )
    if paths:
        r.s.execute(
            insert(r.t["t_distribution_path"]),
            [dict(distribution_id=mid, **path) for path in paths],
        )
    issued = now()
    ticket = r.add(
        "download_ticket",
        distribution_id=mid,
        ticket_uuid=uid(),
        issued_at=issued,
        valid_until=min(now(ttl), expires),
        consumed_at=issued if direct else None,
    )
    r.audit(user, "package", "distribution", mid)
    if direct:
        # Issue and consume in this transaction. Nothing can be redeemed later,
        # and the signed bytes never have to cross a filesystem or host boundary.
        r.audit(user, "download", "distribution", mid)
        return payload
    directory = home / "packages"
    try:
        directory.mkdir(exist_ok=True)
        publish(directory / package, payload)
    except OSError as exc:
        raise PackageError("PACKAGE_WRITE", "无法生成执行包，请管理员检查存储空间和权限后重试", mid, exc) from exc
    return {"ticket": ticket.ticket_uuid, "valid_until": ticket.valid_until}


def redeem(platform, ticket, home):
    r = platform.r
    row = r.one("download_ticket", ticket_uuid=ticket)
    allow(row, "下载凭证无效")
    dist = r.get("distribution", row.distribution_id)
    allow(
        dist.user_id == platform.user.id
        and dist.status == "ready"
        and r.consume(ticket, now()),
        "凭证无效、已撤销或过期",
    )
    try:
        payload = (home / "packages" / (dist.id + ".zip")).read_bytes()
    except FileNotFoundError as exc:
        raise PackageError("PACKAGE_MISSING", "执行包已丢失，请重新下载", dist.id, exc, 410) from exc
    except OSError as exc:
        raise PackageError("PACKAGE_READ", "执行包暂时无法读取，请稍后重试", dist.id, exc) from exc
    if hashlib.sha256(payload).hexdigest() != dist.package_hash:
        raise PackageError("PACKAGE_CORRUPT", "执行包损坏，请重新下载", dist.id, status=409)
    r.audit(platform.user, "download", "distribution", dist.id)
    return payload
