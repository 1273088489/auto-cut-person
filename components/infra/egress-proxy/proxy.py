#!/usr/bin/env python3
"""Small CONNECT-only egress choke point for the local Compose stack."""

from __future__ import annotations

import argparse
import ipaddress
import json
import select
import socket
import socketserver
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Callable, Iterable


MAX_REQUEST_BYTES = 16 * 1024
MAX_HEADER_COUNT = 64
CONNECT_TIMEOUT_SECONDS = 10
UPSTREAM_CONNECT_TIMEOUT_SECONDS = 5
IDLE_TIMEOUT_SECONDS = 60
TLS_RECORD_HEADER_BYTES = 5
MAX_TLS_RECORD_BYTES = 18 * 1024

BLOCKED_V4 = tuple(ipaddress.ip_network(value) for value in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
    "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
    "192.31.196.0/24", "192.52.193.0/24", "192.88.99.0/24", "192.168.0.0/16",
    "192.175.48.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
    "224.0.0.0/4", "240.0.0.0/4",
))
BLOCKED_V6 = tuple(ipaddress.ip_network(value) for value in (
    "::/128", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
    "2001::/23", "2002::/16", "3ffe::/16", "3fff::/20", "5f00::/16",
    "fc00::/7", "fe80::/10", "ff00::/8",
))


class PolicyDenied(Exception):
    pass


def is_public_address(value: str) -> bool:
    try:
        address = ipaddress.ip_address(value.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    blocked = BLOCKED_V4 if isinstance(address, ipaddress.IPv4Address) else BLOCKED_V6
    return address.is_global and not any(address in network for network in blocked) and not any((
        address.is_loopback,
        address.is_link_local,
        address.is_multicast,
        address.is_private,
        address.is_reserved,
        address.is_unspecified,
    ))


def parse_authority(value: str) -> tuple[str, int]:
    if not value or "@" in value or any(char in value for char in "/?#\\"):
        raise PolicyDenied("invalid_authority")
    if value.startswith("["):
        closing = value.find("]")
        if closing < 0 or value[closing + 1 : closing + 2] != ":":
            raise PolicyDenied("invalid_authority")
        host, raw_port = value[1:closing], value[closing + 2 :]
    else:
        if value.count(":") != 1:
            raise PolicyDenied("invalid_authority")
        host, raw_port = value.rsplit(":", 1)
    try:
        port = int(raw_port, 10)
    except ValueError as error:
        raise PolicyDenied("invalid_port") from error
    if port != 443:
        raise PolicyDenied("port_not_allowed")
    host = host.rstrip(".").lower()
    if not host or len(host) > 253:
        raise PolicyDenied("invalid_host")
    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError as error:
        raise PolicyDenied("invalid_host") from error
    if host in {"localhost", "local"} or host.endswith((".localhost", ".local")):
        raise PolicyDenied("non_public_host")
    return host, port


@dataclass(frozen=True)
class ResolvedTarget:
    family: int
    address: str
    sockaddr: tuple


Resolver = Callable[..., Iterable[tuple]]
Connector = Callable[[ResolvedTarget, float], socket.socket]


def resolve_public_targets(host: str, port: int, resolver: Resolver = socket.getaddrinfo) -> list[ResolvedTarget]:
    if _is_literal(host) and not is_public_address(host):
        raise PolicyDenied("non_public_address")
    try:
        answers = resolver(host, port, type=socket.SOCK_STREAM)
    except OSError as error:
        raise PolicyDenied("dns_resolution_failed") from error
    targets: list[ResolvedTarget] = []
    seen: set[tuple[int, str]] = set()
    for family, socktype, _protocol, _canonname, sockaddr in answers:
        if socktype not in (0, socket.SOCK_STREAM) or family not in (socket.AF_INET, socket.AF_INET6):
            continue
        address = str(sockaddr[0]).split("%", 1)[0]
        if not is_public_address(address):
            raise PolicyDenied("non_public_dns_answer")
        key = (family, address)
        if key not in seen:
            targets.append(ResolvedTarget(family, address, sockaddr))
            seen.add(key)
    if not targets:
        raise PolicyDenied("dns_resolution_failed")
    return sorted(targets, key=lambda target: 0 if target.family == socket.AF_INET else 1)


def _is_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        return True
    except ValueError:
        return False


def connect_pinned(target: ResolvedTarget, timeout: float) -> socket.socket:
    upstream = socket.socket(target.family, socket.SOCK_STREAM)
    upstream.settimeout(timeout)
    try:
        upstream.connect(target.sockaddr)
        peer = str(upstream.getpeername()[0]).split("%", 1)[0]
        if ipaddress.ip_address(peer) != ipaddress.ip_address(target.address) or not is_public_address(peer):
            raise PolicyDenied("peer_address_mismatch")
        upstream.settimeout(None)
        return upstream
    except Exception:
        upstream.close()
        raise


class AuditSink:
    def __init__(self, stream=sys.stdout):
        self.stream = stream
        self._lock = threading.Lock()

    def emit(self, *, connection_id: str, decision: str, reason: str, host: str | None = None) -> None:
        record = {
            "event": "egress_connect",
            "connection_id": connection_id,
            "decision": decision,
            "reason": reason,
            "destination_host": host or "unparsed",
            "destination_port": 443,
        }
        with self._lock:
            self.stream.write(json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n")
            self.stream.flush()


class EgressProxyHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        connection_id = uuid.uuid4().hex[:16]
        host: str | None = None
        upstream: socket.socket | None = None
        try:
            raw = self._read_request()
            request_line, headers = _parse_request(raw)
            if request_line == "GET /healthz HTTP/1.1" and ("host", "localhost") in headers:
                self.request.sendall(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                return
            host, targets = evaluate_connect_request(raw, self.server.resolver, self.server.allowed_hosts)
            last_error: Exception | None = None
            for target in targets:
                try:
                    upstream = self.server.connector(target, UPSTREAM_CONNECT_TIMEOUT_SECONDS)
                    break
                except (OSError, PolicyDenied) as error:
                    last_error = error
            if upstream is None:
                raise PolicyDenied("upstream_connect_failed") from last_error
            self.request.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            first_record = receive_client_hello(self.request, host)
            upstream.sendall(first_record)
            self.server.audit.emit(connection_id=connection_id, decision="allow", reason="public_https", host=host)
            _relay(self.request, upstream)
        except PolicyDenied as error:
            self.server.audit.emit(connection_id=connection_id, decision="deny", reason=str(error), host=host)
            try:
                self.request.sendall(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
        except (OSError, ValueError):
            self.server.audit.emit(connection_id=connection_id, decision="deny", reason="invalid_request", host=host)
        finally:
            if upstream is not None:
                upstream.close()

    def _read_request(self) -> bytes:
        self.request.settimeout(CONNECT_TIMEOUT_SECONDS)
        buffer = bytearray()
        while b"\r\n\r\n" not in buffer:
            chunk = self.request.recv(4096)
            if not chunk:
                raise PolicyDenied("incomplete_request")
            buffer.extend(chunk)
            if len(buffer) > MAX_REQUEST_BYTES:
                raise PolicyDenied("request_too_large")
        request, trailing = bytes(buffer).split(b"\r\n\r\n", 1)
        if trailing:
            raise PolicyDenied("unexpected_tunnel_bytes")
        return request


class EgressProxyServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address, *, resolver=socket.getaddrinfo, connector=connect_pinned, audit=None, allowed_hosts=()):
        self.resolver = resolver
        self.connector = connector
        self.audit = audit or AuditSink()
        self.allowed_hosts = frozenset(_normalize_allowed_host(host) for host in allowed_hosts)
        if not self.allowed_hosts:
            raise ValueError("at least one allowed host is required")
        super().__init__(address, EgressProxyHandler)


def _parse_request(raw: bytes) -> tuple[str, list[tuple[str, str]]]:
    try:
        lines = raw.decode("ascii").split("\r\n")
    except UnicodeDecodeError as error:
        raise PolicyDenied("invalid_request") from error
    if not lines or len(lines) - 1 > MAX_HEADER_COUNT:
        raise PolicyDenied("invalid_request")
    headers = []
    for line in lines[1:]:
        if not line or ":" not in line:
            raise PolicyDenied("invalid_request")
        name, value = line.split(":", 1)
        if not name.replace("-", "").isalnum():
            raise PolicyDenied("invalid_request")
        headers.append((name.lower(), value.strip()))
    return lines[0], headers


def evaluate_connect_request(raw: bytes, resolver: Resolver = socket.getaddrinfo, allowed_hosts: Iterable[str] | None = None) -> tuple[str, list[ResolvedTarget]]:
    if raw.endswith(b"\r\n\r\n"):
        raw = raw[:-4]
    request_line, headers = _parse_request(raw)
    parts = request_line.split(" ")
    if len(parts) != 3:
        raise PolicyDenied("connect_required")
    method, authority, version = parts
    if method != "CONNECT" or version != "HTTP/1.1":
        raise PolicyDenied("connect_required")
    if any(name == "proxy-authorization" for name, _value in headers):
        raise PolicyDenied("proxy_credentials_not_accepted")
    host, port = parse_authority(authority)
    if allowed_hosts is not None and host not in frozenset(allowed_hosts):
        raise PolicyDenied("host_not_allowed")
    return host, resolve_public_targets(host, port, resolver)


def _normalize_allowed_host(value: str) -> str:
    host, _port = parse_authority(f"{value.strip()}:443")
    if _is_literal(host):
        raise ValueError("allowed hosts must be DNS names")
    return host


def validate_tls_record(value: bytes) -> None:
    if len(value) < TLS_RECORD_HEADER_BYTES or value[0] != 0x16 or value[1] != 0x03:
        raise PolicyDenied("tls_required")
    record_length = int.from_bytes(value[3:5], "big")
    if record_length < 4 or record_length > MAX_TLS_RECORD_BYTES or len(value) != TLS_RECORD_HEADER_BYTES + record_length:
        raise PolicyDenied("invalid_client_hello")


def validate_client_hello(value: bytes, expected_host: str) -> None:
    validate_tls_record(value)
    body = value[TLS_RECORD_HEADER_BYTES:]
    if body[0] != 0x01:
        raise PolicyDenied("client_hello_required")
    handshake_length = int.from_bytes(body[1:4], "big")
    if handshake_length != len(body) - 4 or handshake_length < 38:
        raise PolicyDenied("invalid_client_hello")
    cursor = 4 + 2 + 32
    cursor = _skip_vector(body, cursor, 1)
    cursor = _skip_vector(body, cursor, 2)
    cursor = _skip_vector(body, cursor, 1)
    if cursor == len(body):
        if _is_literal(expected_host):
            return
        raise PolicyDenied("sni_required")
    extensions_end = _vector_end(body, cursor, 2)
    if extensions_end != len(body):
        raise PolicyDenied("invalid_client_hello")
    cursor += 2
    server_name = None
    while cursor < extensions_end:
        if cursor + 4 > extensions_end:
            raise PolicyDenied("invalid_client_hello")
        extension_type = int.from_bytes(body[cursor:cursor + 2], "big")
        extension_length = int.from_bytes(body[cursor + 2:cursor + 4], "big")
        cursor += 4
        extension_end = cursor + extension_length
        if extension_end > extensions_end:
            raise PolicyDenied("invalid_client_hello")
        if extension_type == 0:
            server_name = _parse_sni(body[cursor:extension_end])
        cursor = extension_end
    if _is_literal(expected_host):
        if server_name is not None and server_name != expected_host:
            raise PolicyDenied("sni_mismatch")
    elif server_name != expected_host:
        raise PolicyDenied("sni_mismatch" if server_name else "sni_required")


def receive_client_hello(sock: socket.socket, expected_host: str) -> bytes:
    header = _receive_exact(sock, TLS_RECORD_HEADER_BYTES, CONNECT_TIMEOUT_SECONDS)
    if len(header) != TLS_RECORD_HEADER_BYTES:
        raise PolicyDenied("tls_required")
    record_length = int.from_bytes(header[3:5], "big")
    if record_length < 4 or record_length > MAX_TLS_RECORD_BYTES:
        raise PolicyDenied("invalid_client_hello")
    body = _receive_exact(sock, record_length, CONNECT_TIMEOUT_SECONDS)
    record = header + body
    validate_client_hello(record, expected_host)
    return record


def _vector_end(value: bytes, cursor: int, length_bytes: int) -> int:
    if cursor + length_bytes > len(value):
        raise PolicyDenied("invalid_client_hello")
    size = int.from_bytes(value[cursor:cursor + length_bytes], "big")
    end = cursor + length_bytes + size
    if end > len(value):
        raise PolicyDenied("invalid_client_hello")
    return end


def _skip_vector(value: bytes, cursor: int, length_bytes: int) -> int:
    return _vector_end(value, cursor, length_bytes)


def _parse_sni(value: bytes) -> str:
    end = _vector_end(value, 0, 2)
    cursor = 2
    while cursor < end:
        if cursor + 3 > end:
            raise PolicyDenied("invalid_client_hello")
        name_type = value[cursor]
        name_length = int.from_bytes(value[cursor + 1:cursor + 3], "big")
        cursor += 3
        name_end = cursor + name_length
        if name_end > end:
            raise PolicyDenied("invalid_client_hello")
        if name_type == 0:
            try:
                return value[cursor:name_end].decode("ascii").rstrip(".").lower()
            except UnicodeDecodeError as error:
                raise PolicyDenied("invalid_client_hello") from error
        cursor = name_end
    raise PolicyDenied("sni_required")


def _receive_exact(sock: socket.socket, size: int, timeout: float) -> bytes:
    sock.settimeout(timeout)
    result = bytearray()
    while len(result) < size:
        chunk = sock.recv(size - len(result))
        if not chunk:
            break
        result.extend(chunk)
    sock.settimeout(None)
    return bytes(result)


def _relay(client: socket.socket, upstream: socket.socket) -> None:
    last_activity = time.monotonic()
    sockets = (client, upstream)
    while True:
        ready, _writable, exceptional = select.select(sockets, (), sockets, 1)
        if exceptional or time.monotonic() - last_activity > IDLE_TIMEOUT_SECONDS:
            return
        for source in ready:
            data = source.recv(64 * 1024)
            if not data:
                return
            destination = upstream if source is client else client
            destination.sendall(data)
            last_activity = time.monotonic()


def main() -> None:
    parser = argparse.ArgumentParser(description="AUTO-cut controlled HTTPS egress proxy")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=3128)
    parser.add_argument("--allow-hosts", required=True, help="comma-separated DNS hosts permitted for HTTPS CONNECT")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check:
        if not 1 <= args.port <= 65535:
            raise SystemExit("invalid proxy port")
        return
    allowed_hosts = tuple(item.strip() for item in args.allow_hosts.split(",") if item.strip())
    with EgressProxyServer((args.host, args.port), allowed_hosts=allowed_hosts) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
