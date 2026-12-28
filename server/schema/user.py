"""Validate only fields that can be changed by the account manager."""


def changes(data):
    if not data or set(data) - {"display_name", "is_active", "employee_no"}:
        raise ValueError("仅支持修改姓名、工号或启用状态")
    fields = {}
    for key, value in data.items():
        if key == "is_active":
            if type(value) is not bool:
                raise ValueError("启用状态须为布尔值")
            fields[key] = int(value)
        elif key == "employee_no" and value is None:
            fields[key] = None
        else:
            if not isinstance(value, str) or (
                key == "display_name" and not value.strip()
            ):
                raise ValueError("姓名必填，工号应为文本")
            fields[key] = value.strip() or None
    return fields
