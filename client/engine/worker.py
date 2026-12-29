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
        if sys.prefix == sys.base_prefix or not Path(sys.prefix).samefile(
            os.environ["VIRTUAL_ENV"]
        ):
            channel.write(b'{"error":"INTEGRITY_ERROR"}')
            channel.close()
            return
        entry = runpy.run_path(str(Path.cwd() / "main.py"))["execute"]
        if message["context"].get("long_running") is True:
            # The runner creates this marker only on cancellation. Resolve
            # before execute so the script can safely change directories.
            stop = Path(message["context"]["temp_dir"]) / ".stop-requested"
            message["context"]["stop_requested"] = stop.exists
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
