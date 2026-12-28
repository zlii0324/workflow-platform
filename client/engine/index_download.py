"""Run pip's resolver in the new venv, restricted to the configured Simple mirror."""

import ipaddress
import sys
from urllib.parse import urlsplit


def main():
    if sys.prefix == sys.base_prefix:
        raise SystemExit("Expected an isolated step venv")
    _, pip_base, index, *args = sys.argv
    # Borrow pip itself, without exposing the engine's installed packages to
    # the resolver or adding them to the persistent step environment.
    sys.path.insert(0, pip_base)
    import pip

    sys.path.pop(0)
    from pip._internal.cli.main import main as pip_main
    from pip._internal.network.session import PipSession

    mirror = urlsplit(index)
    port = mirror.port or (443 if mirror.scheme == "https" else 80)
    original = PipSession.send

    def send(session, request, **kwargs):
        # pip can follow absolute links in index pages, redirects and metadata.
        url = urlsplit(request.url)
        if (
            url.scheme != mirror.scheme
            or url.hostname != mirror.hostname
            or (url.port or (443 if url.scheme == "https" else 80)) != port
            or url.username is not None
        ):
            raise SystemExit(75)
        return original(session, request, **kwargs)

    def check_connection(event, args):
        if event == "socket.connect":
            address = args[1]
            ip = ipaddress.ip_address(address[0])
            if (
                address[1] != port
                or not ip.is_private
                or ip.is_link_local
                or ip.is_reserved
                or ip.is_unspecified
            ):
                raise SystemExit(75)

    # These guards affect only this short-lived downloader process.
    PipSession.send = send
    sys.addaudithook(check_connection)
    return pip_main(args)


if __name__ == "__main__":
    sys.exit(main())
