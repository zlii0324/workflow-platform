"""Validate only fields that can be changed by the account manager."""

from shared.protocol import ensure, text


def password(value):
    ensure(text(value) and 8 <= len(value) <= 128, "密码须为 8–128 位且不能全为空白")
    return value


def changes(data):
    if not data or set(data) - {
        "login",
        "display_name",
        "is_active",
        "employee_no",
        "department_id",
    }:
        raise ValueError("仅支持修改账号、姓名、工号、部门或启用状态")
    fields = {}
    if "login" in data:
        name = data["login"]
        ensure(text(name), "请填写账号")
        name = name.strip().lower()
        ensure(
            len(name) <= 64
            and name.isprintable()
            and not any(c.isspace() for c in name),
            "账号不能包含空白或控制字符，最多 64 位",
        )
        fields["login_name"] = name
    if "display_name" in data:
        name = data["display_name"]
        ensure(text(name) and len(name.strip()) <= 100, "姓名必填，最多 100 位")
        fields["display_name"] = name.strip()
    if "employee_no" in data:
        number = data["employee_no"]
        ensure(number is None or isinstance(number, str), "工号应为文本")
        number = (number or "").strip()
        ensure(len(number) <= 64, "工号最多 64 位")
        fields["employee_no"] = number or None
    if "department_id" in data:
        department = data["department_id"]
        ensure(department is None or text(department), "部门标识无效")
        fields["department_id"] = department
    if "is_active" in data:
        ensure(type(data["is_active"]) is bool, "启用状态须为布尔值")
        fields["is_active"] = int(data["is_active"])
    return fields
