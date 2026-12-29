"""Loopback-only server for the self-contained desktop edition."""

import json
import os
import sys
import threading

from waitress import create_server

from server.app import create_app
from server.database.models import ServerDatabase
from server.repository.unit import Unit


def send(**message):
    print(json.dumps(message), flush=True)


def main():
    port = int(os.getenv("WF_LOCAL_PORT", "18765"))
    if not 1024 <= port <= 65535:
        raise ValueError("无效的本地端口")
    home = os.environ["WF_SERVER_HOME"]
    db = ServerDatabase(home)
    with db.session() as s:
        first = not Unit(db, s).one("user_role", role_id="admin")
    db.engine.dispose()
    password = None
    if first:
        send(setup=True)
        line = sys.stdin.buffer.readline()
        if not line:
            return
        password = json.loads(line)["password"]
    app = create_app(home=home, password=password, standalone=True)
    server = create_server(app, host="127.0.0.1", port=port, threads=4)
    send(ready=True, port=port, publicKey=app.signing_key.public_key().public_bytes_raw().hex())

    def watch_parent():
        # Also exit when the parent crashes, including while the app is hidden.
        sys.stdin.buffer.read(1)
        server.close()
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()
    server.run()


if __name__ == "__main__":
    main()
