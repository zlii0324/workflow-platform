"""Single trusted local step worker, launched via python -I -B.

This is a native process, NOT a sandbox. It runs only after approval in Runner.
"""

import json
import os
import runpy
import sys
from pathlib import Path


def main():
    # Only a result envelope uses the IPC channel. Suppress arbitrary application
    # logging (including stdout inherited by native libraries and subprocesses).
    channel = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        message = json.load(sys.stdin.buffer)
        # The Windows embeddable interpreter explicitly lists the host packages
        # in its ._pth file. Keep application packages out of step imports too.
        sys.path[:] = [
            p for p in sys.path if Path(p).name not in ("site-packages", "backend")
        ]
        if message.get("packages"):
            sys.path.append(message["packages"])
        entry = runpy.run_path(str(Path.cwd() / "main.py"))["execute"]
        value = entry(message["inputs"], message["context"])
        if not isinstance(value, dict):
            result = {"error": "OUTPUT_VALIDATION_ERROR"}
        else:
            try:
                data = json.dumps({"outputs": value}, allow_nan=False).encode()
            except (ValueError, TypeError, OverflowError, RecursionError):
                result = {"error": "SERIALIZATION_ERROR"}
            else:
                if len(data) <= 8 * 1024 * 1024:
                    channel.write(data)
                    channel.close()
                    return
                result = {"error": "RESULT_TOO_LARGE"}
    except PermissionError:
        result = {"error": "PERMISSION_DENIED"}
    except FileNotFoundError:
        result = {"error": "FILE_NOT_FOUND"}
    except FileExistsError:
        result = {"error": "FILE_ALREADY_EXISTS"}
    except ModuleNotFoundError:
        result = {"error": "DEPENDENCY_MISSING"}
    except ConnectionRefusedError:
        result = {"error": "CONNECTION_REFUSED"}
    except BaseException as exc:
        # Never serialize exception reprs, user inputs, tracebacks or source code.
        result = {"error": "EXECUTION_ERROR"}
        frame = exc.__traceback__
        while frame:
            if frame.tb_frame.f_code.co_filename == str(Path.cwd() / "main.py"):
                result["script_line"] = frame.tb_lineno
            frame = frame.tb_next
    channel.write(json.dumps(result).encode())
    channel.close()


if __name__ == "__main__":
    main()
