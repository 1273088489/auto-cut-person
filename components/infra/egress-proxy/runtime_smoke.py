#!/usr/bin/env python3
"""Socket-level synthetic HTTPS proof; makes no external connection."""

import io
import socket
import ssl
import subprocess
import tempfile
import threading
from pathlib import Path

from proxy import AuditSink, EgressProxyHandler, ResolvedTarget


PUBLIC_FIXTURE_ADDRESS = "93.184.216.34"
MOCK_HOST = "mock.example"


class PinnedSocket:
    def __init__(self, inner):
        self.inner = inner

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def getpeername(self):
        return (PUBLIC_FIXTURE_ADDRESS, 443)


class HandlerServer:
    def __init__(self, connector, audit):
        self.connector = connector
        self.audit = audit
        self.allowed_hosts = frozenset({MOCK_HOST})
        self.resolver = lambda _host, port, type=socket.SOCK_STREAM: [
            (socket.AF_INET, type, socket.IPPROTO_TCP, "", (PUBLIC_FIXTURE_ADDRESS, port))
        ]


def generate_certificate(directory: Path) -> tuple[Path, Path]:
    certificate = directory / "certificate.pem"
    private_key = directory / "private-key.pem"
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-days", "1", "-subj", f"/CN={MOCK_HOST}",
            "-addext", f"subjectAltName=DNS:{MOCK_HOST}",
            "-keyout", str(private_key), "-out", str(certificate),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return certificate, private_key


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="auto-cut-egress-smoke-") as temporary:
        certificate, private_key = generate_certificate(Path(temporary))
        endpoint_proxy, endpoint_server = socket.socketpair()
        client, handler_client = socket.socketpair()
        audit_output = io.StringIO()
        failures = []

        server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_context.load_cert_chain(certificate, private_key)

        def connector(_target: ResolvedTarget, _timeout: float):
            return PinnedSocket(endpoint_proxy)

        def endpoint():
            try:
                with server_context.wrap_socket(endpoint_server, server_side=True) as tls:
                    request = tls.recv(4096)
                    if not request.startswith(b"GET /healthz HTTP/1.1\r\n"):
                        raise RuntimeError("mock HTTPS request mismatch")
                    tls.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK")
            except Exception as error:
                failures.append(error)

        endpoint_thread = threading.Thread(target=endpoint, daemon=True)
        handler_thread = threading.Thread(
            target=lambda: EgressProxyHandler(
                handler_client,
                ("synthetic-client", 0),
                HandlerServer(connector, AuditSink(audit_output)),
            ),
            daemon=True,
        )
        endpoint_thread.start()
        handler_thread.start()

        client.sendall(
            f"CONNECT {MOCK_HOST}:443 HTTP/1.1\r\nHost: {MOCK_HOST}:443\r\n\r\n".encode("ascii")
        )
        response = client.recv(4096)
        if b"200 Connection Established" not in response:
            raise RuntimeError("proxy CONNECT failed")

        client_context = ssl.create_default_context()
        client_context.check_hostname = False
        client_context.verify_mode = ssl.CERT_NONE
        with client_context.wrap_socket(client, server_hostname=MOCK_HOST) as tls:
            tls.settimeout(5)
            tls.sendall(f"GET /healthz HTTP/1.1\r\nHost: {MOCK_HOST}\r\nConnection: close\r\n\r\n".encode("ascii"))
            result = bytearray()
            while True:
                try:
                    chunk = tls.recv(4096)
                except TimeoutError:
                    break
                if not chunk:
                    break
                result.extend(chunk)

        endpoint_thread.join(timeout=5)
        handler_thread.join(timeout=5)
        if failures:
            raise failures[0]
        if b"200 OK" not in result or not result.endswith(b"OK"):
            raise RuntimeError("mock HTTPS response mismatch")
        audit = audit_output.getvalue()
        if '"decision":"allow"' not in audit or MOCK_HOST not in audit:
            raise RuntimeError("allow audit record missing")
        if "/healthz" in audit or "Host:" in audit:
            raise RuntimeError("audit record contains HTTPS request data")
        print("Synthetic HTTPS tunnel runtime smoke passed.")


if __name__ == "__main__":
    main()
