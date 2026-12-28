"""Export reviewed manifests from a single authorization snapshot. No imports of client workers."""

import base64
import hashlib
import io
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from server.database.models import now, uid
from server.service.platform import allow
from shared.files import publish
from shared.protocol import canonical, digest, ensure, key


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


def prepare(platform, vid, k, home, ttl, retention):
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
    package = mid + ".zip"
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
        package_hash=hashlib.sha256(blob.getvalue()).hexdigest(),
    )
    for i, (entry, _) in items.items():
        r.add(
            "distribution_item",
            distribution_id=mid,
            version_id=i,
            content_hash=entry["hash"],
        )
    for path in paths:
        r.add("distribution_path", distribution_id=mid, **path)
    ticket = r.add(
        "download_ticket",
        distribution_id=mid,
        ticket_uuid=uid(),
        issued_at=now(),
        valid_until=min(now(ttl), expires),
    )
    r.audit(user, "package", "distribution", mid)
    directory = home / "packages"
    directory.mkdir(exist_ok=True)
    publish(directory / package, blob.getvalue())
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
    payload = (home / "packages" / (dist.id + ".zip")).read_bytes()
    ensure(hashlib.sha256(payload).hexdigest() == dist.package_hash, "执行包损坏")
    r.audit(platform.user, "download", "distribution", dist.id)
    return payload
