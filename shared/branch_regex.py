"""Bounded, non-backtracking text predicates for assistant branches."""


def compile_pattern(pattern):
    """Validate the exact pattern used by both the editor and the runner."""
    if not isinstance(pattern, str) or not pattern:
        raise ValueError("请输入正则表达式。")
    if len(pattern) > 1024:
        raise ValueError("正则表达式不能超过 1024 个字符。")

    # Never fall back to a backtracking engine for untrusted shared rules.
    try:
        from re2 import Options, compile as re2_compile, error as Re2Error
    except ImportError:
        raise ValueError("正则表达式需要 google-re2，请更新平台依赖。") from None

    options = Options()
    options.log_errors = False  # Diagnostic output can include the pattern.
    options.max_mem = 1 << 20
    options.never_capture = True  # Only a yes/no answer is needed.
    try:
        # google-re2 already caches up to 128 entries by source and options.
        return re2_compile(pattern, options=options)
    except UnicodeError:
        raise ValueError("正则表达式包含无效字符。") from None
    except Re2Error as exc:
        # Keep the expression and its fragments out of errors and logs.
        reason = str(exc).split(":", 1)[0].lower()
        if "missing ]" in reason or "character class" in reason:
            hint = "请检查方括号中的字符范围和闭合符号。"
        elif "parenthesis" in reason or "missing )" in reason or "unexpected )" in reason:
            hint = "请检查圆括号是否成对。"
        elif "perl operator" in reason:
            hint = "RE2 不支持前后查找等扩展语法。"
        elif "escape" in reason or "backslash" in reason:
            hint = "请检查转义字符，RE2 不支持反向引用。"
        elif "repetition" in reason:
            hint = "请检查重复次数和量词的位置。"
        elif "too large" in reason:
            hint = "表达式过于复杂，请简化后重试。"
        else:
            hint = "请检查 RE2 语法。"
        raise ValueError("正则表达式无效，" + hint) from None
