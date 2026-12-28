"""Versioned desktop generation rules. Only published, nonempty rules go to members."""

import json

from server.database.models import now, uid
from server.service.platform import allow
from shared.protocol import ensure

KINDS = {"step": "步骤", "workflow": "流程", "assistant": "助手"}


def prompt(r, kind):
    ensure(kind in KINDS, "不支持的提示词类型")
    return r.one("prompt", purpose="desktop.generate." + kind, locale="zh-CN")


def public(kind, row):
    # Encode a single string so a reset ("") remains distinct from any user text
    # while respecting the existing nonblank t_prompt_version.body constraint.
    return dict(kind=kind, version=row.version_no, content=json.loads(row.body))


def current(p):
    rules = []
    for kind in KINDS:
        meta = prompt(p.r, kind)
        selected = meta and p.r.one("prompt_selection", prompt_id=meta.id)
        if selected:
            rule = public(
                kind, p.r.get("prompt_version", (meta.id, selected.version_no))
            )
            if rule["content"]:
                rules.append(rule)
    return rules


def history(p, kind):
    allow(p.admin)
    meta = prompt(p.r, kind)
    if not meta:
        return []
    rows = p.r.find("prompt_version", prompt_id=meta.id)
    return [
        dict(public(kind, row), created_at=row.created_at)
        for row in sorted(rows, key=lambda row: row.version_no, reverse=True)
    ]


def save(p, kind, data):
    allow(p.admin)
    r = p.r
    meta = prompt(r, kind)
    ensure(
        set(data) == {"content"}
        and isinstance(data["content"], str)
        and len(data["content"]) <= 2000,
        "请提供不超过 2000 字的提示词",
    )
    content = data["content"].strip()
    if not meta:
        meta = r.add(
            "prompt",
            id=uid(),
            purpose="desktop.generate." + kind,
            locale="zh-CN",
            name=KINDS[kind] + "生成规则",
        )
    selected = r.one("prompt_selection", prompt_id=meta.id)
    version = 1 if not selected else selected.version_no + 1
    stamp = now()
    row = r.add(
        "prompt_version",
        prompt_id=meta.id,
        version_no=version,
        body=json.dumps(content, ensure_ascii=False),
        author_id=p.user.id,
        created_at=stamp,
    )
    if selected:
        selected.version_no = version
        selected.selected_by = p.user.id
        selected.selected_at = stamp
    else:
        r.add(
            "prompt_selection",
            prompt_id=meta.id,
            version_no=version,
            selected_by=p.user.id,
            selected_at=stamp,
        )
    r.audit(
        p.user,
        "publish" if content else "reset",
        "prompt_version",
        meta.id + "/" + str(version),
    )
    return public(kind, row)
