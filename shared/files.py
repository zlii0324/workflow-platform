"""Publish complete file contents by rename on the destination filesystem."""

import os
import tempfile
from pathlib import Path


def publish(target: Path, data: bytes):
    with tempfile.NamedTemporaryFile(
        dir=target.parent, prefix=".write-", delete=False
    ) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)
