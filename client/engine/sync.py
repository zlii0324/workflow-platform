"""Explicit CLI transfers. No package is executed as part of a download."""

import base64
import io
import json
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from client.engine.latest import compact
from shared.database import now, uid
from shared.files import publish
from shared.protocol import canonical, digest, ensure, key, validate, walk


def checked(envelope, public_hex):
    try:
        pub = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_hex))
        pub.verify(
            base64.b64decode(envelope["signature"], validate=True),
            canonical(envelope["body"]),
        )
    except InvalidSignature as exc:
        raise ValueError("签名不正确") from exc
    return envelope["body"]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Remote:
    def __init__(self, url, public_key, token="", account=""):
        self.url = url.rstrip("/")
        parsed = urlparse(self.url)
        ensure(
            parsed.scheme == "https"
            or (
                parsed.scheme == "http"
                and parsed.hostname in ["127.0.0.1", "::1", "localhost"]
            ),
            "远程站点必须使用 HTTPS",
        )
        ensure(
            not (parsed.username or parsed.password or parsed.query or parsed.fragment),
            "无效的服务器地址",
        )
        self.token, self.account, self.public_key = token, account, public_key
        self.opener = (
            build_opener(NoRedirect, ProxyHandler({}))
            if parsed.hostname in {"127.0.0.1", "::1", "localhost"}
            else build_opener(NoRedirect)
        )

    def call(self, path, payload=None):
        req = Request(
            self.url + "/api/" + path,
            data=canonical(payload) if payload is not None else None,
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + self.token,
            },
        )
        try:
            with self.opener.open(req, timeout=30) as resp:
                raw = resp.read(110 * 1024 * 1024 + 1)
                ensure(len(raw) <= 110 * 1024 * 1024, "下载内容超过限制")
                if path == "download" or (
                    path.endswith("/prepare")
                    and resp.headers.get_content_type() == "application/zip"
                ):
                    return raw
                return json.loads(raw)
        except HTTPError as exc:
            try:
                reason = json.loads(exc.read(4096))["error"]
                if self.token:
                    reason = reason.replace(self.token, "[redacted]")
            except (ValueError, KeyError, TypeError, AttributeError):
                reason = (
                    "服务暂不可用，请检查内网网关和后端服务状态"
                    if exc.code == 503 else "请求失败，请检查服务地址和授权"
                )
            finally:
                exc.close()
            stage = "申请执行包" if path.endswith("/prepare") else (
                "领取执行包" if path == "download" else "服务请求"
            )
            raise ValueError(f"{stage}失败 {exc.code} {reason[:300]}") from exc

    def login(self, login, password):
        info = self.call("login", {"login": login, "password": password})
        self.token = info["token"]
        self.account = info["user"]["uuid"]
        return self

    def profile(self, db, s):
        model = db.tables["t_server_profile"]
        profile = (
            s.query(model)
            .filter_by(base_url=self.url, account_uuid=self.account)
            .one_or_none()
        )
        if not profile:
            profile = model(id=uid(), base_url=self.url, account_uuid=self.account)
            s.add(profile)
            s.flush()
        return profile.id

    def upload(self, app, uuid, version, selected):
        from client.engine.exchange import upload

        specs = app.action(dict(action="export", uuid=uuid, version=version))
        allowed = set(selected)
        ensure(allowed <= {key(obj) for obj in specs}, "选择了无关版本")
        approved = [
            dict(uuid=obj["uuid"], version=obj["version"], hash=digest(obj))
            for obj in specs
            if key(obj) in allowed
        ]
        return upload(self, app, uuid, version, approved)["ids"]

    def record(self, db, s, profile, vid, batch, spec, direction):
        s.add(
            db.tables["t_resource_transfer"](
                id=uid(),
                profile_id=profile,
                batch_uuid=batch,
                resource_uuid=spec["uuid"],
                version_no=spec["version"],
                local_version_id=vid,
                direction=direction,
                status="success",
                remote_hash=digest(spec),
                started_at=now(),
                finished_at=now(),
            )
        )

    def download(self, app, entry):
        raw = self.call("resources/" + entry["id"] + "/prepare", {"direct": True})
        if isinstance(raw, dict):  # Legacy server returned a single-use ticket.
            raw = self.call("download", {"ticket": raw["ticket"]})
        return self.receive(app, raw, entry)

    def receive(self, app, raw, entry):
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            ensure(
                sum(i.file_size for i in z.infolist()) <= 110 * 1024**2
                and len(z.infolist()) < 10000,
                "压缩包超限",
            )
            expected = {"manifest.json"}
            ensure(
                len(z.namelist()) == len(set(z.namelist())), "不允许重复的执行包路径"
            )
            scope = checked(json.loads(z.read("manifest.json")), self.public_key)
            ensure(
                scope["account"] == self.account and tuple(scope["root"]) == key(entry),
                "下载目标不匹配",
            )
            specs = {}
            # Read only indexed files. Never extract paths supplied by an archive.
            for i, item in enumerate(scope["entries"]):
                expected.add(f"{i}/spec.json")
                spec = json.loads(z.read(f"{i}/spec.json"))
                ensure(
                    "code" not in spec and key(spec) not in specs, "重复的执行包内容"
                )
                if spec["kind"] == "step":
                    expected.update((f"{i}/main.py", f"{i}/requirements.txt"))
                    spec["code"] = z.read(f"{i}/main.py").decode()
                    requirements = "".join(
                        d["name"] + "==" + d["version"] + "\n"
                        for d in spec.get("dependencies", [])
                    )
                    ensure(
                        z.read(f"{i}/requirements.txt") == requirements.encode(),
                        "依赖声明不匹配",
                    )
                ensure(
                    key(item) == key(spec) and digest(spec) == item["hash"],
                    "执行包内容已变化",
                )
                validate(spec, lambda u, v: specs[u, v])
                specs[key(spec)] = spec
            ensure(set(z.namelist()) == expected, "执行包包含未声明的路径")
            ensure(
                set(specs)
                == {
                    key(x) for _, x in walk(specs[key(entry)], lambda u, v: specs[u, v])
                },
                "包含多余资源",
            )
        db = app.db
        with db.session(True) as s:
            repo = db.resources(s)
            profile = self.profile(db, s)
            batch = uid()
            for item in scope["entries"]:
                spec = specs[key(item)]
                try:
                    vid = repo.version_id(*key(spec))
                except KeyError:
                    vid = repo.save(spec, item["owner"])
                else:
                    ensure(
                        digest(repo.load(*key(spec))) == digest(spec),
                        "同版本已存在且内容不同，请另存新版本",
                    )
                    existing = s.get(db.tables["t_local_origin"], vid)
                    ensure(
                        existing
                        and (
                            existing.origin_kind in ("local", "generated")
                            or existing.publisher_uuid == item["owner"]
                        ),
                        "版本来源冲突",
                    )
                origin = s.get(db.tables["t_local_origin"], vid)
                name = item.get("owner_name")
                if not isinstance(name, str) or not name.strip():
                    name = None
                if origin and origin.origin_kind == "imported" and name:
                    origin.publisher_name = name
                if not origin:
                    s.add(
                        db.tables["t_local_origin"](
                            version_id=vid,
                            origin_kind="imported",
                            publisher_uuid=item["owner"],
                            publisher_name=name,
                            manifest_hash=digest(scope),
                            recorded_at=now(),
                        )
                    )
                State = db.tables["t_remote_state"]
                state = s.get(State, (profile, vid))
                direct = key(spec) == key(entry) or bool(state and state.can_execute)
                s.merge(
                    State(
                        profile_id=profile,
                        version_id=vid,
                        remote_status="ready",
                        can_execute=int(direct),
                        checked_at=now(),
                    )
                )
                self.record(db, s, profile, vid, batch, spec, "download")
            s.flush()
            compact(repo, app.owner)
        return list(specs)

    def invalidate(self, app, entry):
        with app.db.session(True) as s:
            try:
                vid = app.db.resources(s).version_id(*key(entry))
            except KeyError:
                return
            profile = self.profile(app.db, s)
            for table in ("t_execution_permit", "t_remote_state"):
                row = s.get(app.db.tables[table], (profile, vid))
                if row is None:
                    continue
                if table == "t_execution_permit":
                    row.revoked_at = now()
                else:
                    row.can_execute = 0

    def run(
        self,
        app,
        entry,
        inputs,
        confirmed=False,
        offline=False,
        confirm=None,
        on_event=None,
        control=None,
        debug=None,
    ):
        ensure(confirmed, "需审阅并确认")
        proof = None
        if not offline:
            try:
                proof = self.call("resources/" + entry["id"] + "/permit", {})
            except ValueError:
                self.invalidate(app, entry)
                raise
        return app.action(
            dict(
                action="run",
                uuid=entry["uuid"],
                version=entry["version"],
                inputs=inputs,
                confirmed=True,
                remote=(self, proof),
                _on_event=on_event,
                _control=control,
                debug=debug or {},
            ),
            confirm=confirm,
        )


def authorize(app, s, repo, root, remote):
    # This API accepts a trusted Remote instance only, never an IPC-supplied key.
    ensure(isinstance(remote, tuple) and isinstance(remote[0], Remote), "无效连接")
    conn, proof = remote
    db = app.db
    profile = conn.profile(db, s)
    vid = repo.version_id(*key(root))
    Permit = db.tables["t_execution_permit"]
    cached = s.get(Permit, (profile, vid))
    direct = proof is not None
    storage = db.home / "proofs"
    storage.mkdir(exist_ok=True, mode=0o700)
    if not direct:
        ensure(
            cached
            and cached.policy_mode == "offline"
            and cached.revoked_at is None
            and cached.valid_until > now(),
            "离线许可无效",
        )
        ensure(Path(cached.proof_key).name == cached.proof_key, "非法许可索引")
        proof = json.loads((storage / cached.proof_key).read_bytes())
    claims = checked(proof, conn.public_key)
    scope = claims["scope"]
    ensure(
        scope["account"] == conn.account
        and tuple(scope["root"]) == key(root)
        and digest(scope) == claims["scope_hash"],
        "许可范围不符",
    )
    if claims["policy_mode"] == "offline":
        ensure(claims["checked_at"] <= now() < claims["valid_until"], "离线授权过期")
        if not direct:
            ensure(cached.permit_uuid == claims["permit_uuid"], "离线许可已替换")
    else:
        ensure(
            direct
            and claims["policy_mode"] == "online_only"
            and claims["execution_uuid"],
            "高风险版本需在线确认",
        )
    if direct:
        proof_key = None
        if claims["policy_mode"] == "offline":
            proof_key = digest(proof) + ".json"
            publish(storage / proof_key, canonical(proof))
        fields = {
            k: claims[k]
            for k in (
                "permit_uuid",
                "scope_hash",
                "policy_mode",
                "checked_at",
                "valid_until",
            )
        }
        s.merge(
            Permit(
                profile_id=profile,
                root_version_id=vid,
                proof_key=proof_key,
                revoked_at=None,
                **fields,
            )
        )
    authorized = {key(e): e["hash"] for e in scope["entries"]}

    def load(uuid, version):
        spec = repo.load(uuid, version)
        state = s.get(
            db.tables["t_remote_state"], (profile, repo.version_id(uuid, version))
        )
        ensure(
            state
            and state.remote_status == "ready"
            and (key(spec) != key(root) or state.can_execute)
            and authorized.get(key(spec)) == digest(spec),
            "缺少授权或文件已变",
        )
        return spec

    return load
