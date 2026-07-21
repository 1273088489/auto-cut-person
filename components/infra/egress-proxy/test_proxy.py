import io
import socket
import unittest

from proxy import (
    AuditSink,
    PolicyDenied,
    evaluate_connect_request,
    is_public_address,
    parse_authority,
    resolve_public_targets,
    validate_client_hello,
)


PUBLIC_V4 = "93.184.216.34"


def public_answer(_host, port, type=socket.SOCK_STREAM):
    return [(socket.AF_INET, type, socket.IPPROTO_TCP, "", (PUBLIC_V4, port))]


def client_hello(host):
    encoded = host.encode("ascii")
    names = b"\x00" + len(encoded).to_bytes(2, "big") + encoded
    sni = len(names).to_bytes(2, "big") + names
    extension = b"\x00\x00" + len(sni).to_bytes(2, "big") + sni
    extensions = len(extension).to_bytes(2, "big") + extension
    hello = b"\x03\x03" + bytes(32) + b"\x00" + b"\x00\x02\x13\x01" + b"\x01\x00" + extensions
    handshake = b"\x01" + len(hello).to_bytes(3, "big") + hello
    return b"\x16\x03\x01" + len(handshake).to_bytes(2, "big") + handshake


class ProxyPolicyTests(unittest.TestCase):
    def test_public_address_policy_rejects_special_use_ranges(self):
        for address in (
            "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1",
            "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
            "192.0.0.9", "192.0.0.10", "198.18.0.1", "203.0.113.1",
            "::1", "fe80::1", "fc00::1", "2001:db8::1", "::ffff:127.0.0.1",
        ):
            with self.subTest(address=address):
                self.assertFalse(is_public_address(address))
        self.assertTrue(is_public_address("8.8.8.8"))
        self.assertTrue(is_public_address("2606:4700:4700::1111"))

    def test_only_connect_port_443_authorities_are_accepted(self):
        self.assertEqual(parse_authority("provider.example:443"), ("provider.example", 443))
        self.assertEqual(parse_authority("[2606:4700:4700::1111]:443"), ("2606:4700:4700::1111", 443))
        for authority in ("provider.example:80", "user@provider.example:443", "localhost:443", "bad/path:443"):
            with self.subTest(authority=authority), self.assertRaises(PolicyDenied):
                parse_authority(authority)

    def test_allowlist_rejects_unreviewed_public_hosts(self):
        request = b"CONNECT unreviewed.example:443 HTTP/1.1\r\nHost: unreviewed.example:443\r\n\r\n"
        with self.assertRaisesRegex(PolicyDenied, "host_not_allowed"):
            evaluate_connect_request(request, public_answer, {"approved.example"})

    def test_mixed_dns_answer_fails_closed(self):
        def mixed(_host, port, type=socket.SOCK_STREAM):
            return [
                (socket.AF_INET, type, 6, "", (PUBLIC_V4, port)),
                (socket.AF_INET, type, 6, "", ("169.254.169.254", port)),
            ]

        with self.assertRaisesRegex(PolicyDenied, "non_public_dns_answer"):
            resolve_public_targets("provider.example", 443, mixed)

    def test_each_resolution_rechecks_dns_rebinding(self):
        calls = 0

        def rebinding(_host, port, type=socket.SOCK_STREAM):
            nonlocal calls
            calls += 1
            address = PUBLIC_V4 if calls == 1 else "127.0.0.1"
            return [(socket.AF_INET, type, 6, "", (address, port))]

        self.assertEqual(resolve_public_targets("provider.example", 443, rebinding)[0].address, PUBLIC_V4)
        with self.assertRaisesRegex(PolicyDenied, "non_public_dns_answer"):
            resolve_public_targets("provider.example", 443, rebinding)

    def test_dual_stack_targets_prefer_ipv4_then_fall_back_to_ipv6(self):
        def dual_stack(_host, port, type=socket.SOCK_STREAM):
            return [
                (socket.AF_INET6, type, 6, "", ("2606:4700:4700::1111", port, 0, 0)),
                (socket.AF_INET, type, 6, "", ("8.8.8.8", port)),
            ]

        targets = resolve_public_targets("provider.example", 443, dual_stack)
        self.assertEqual([target.address for target in targets], ["8.8.8.8", "2606:4700:4700::1111"])

    def test_public_synthetic_https_endpoint_is_allowed_without_leaking_request_data(self):
        audit_output = io.StringIO()
        host, targets = evaluate_connect_request(
            b"CONNECT mock.example:443 HTTP/1.1\r\nHost: mock.example:443\r\n\r\n",
            public_answer,
        )
        self.assertEqual(host, "mock.example")
        self.assertEqual([target.address for target in targets], [PUBLIC_V4])
        validate_client_hello(client_hello(host), host)
        AuditSink(audit_output).emit(
            connection_id="synthetic", decision="allow", reason="public_https", host=host
        )
        audit = audit_output.getvalue()
        self.assertIn('"decision":"allow"', audit)
        self.assertIn('"destination_host":"mock.example"', audit)
        self.assertNotIn("Host:", audit)
        self.assertNotIn("hello", audit)

    def test_http_and_private_redirect_destination_are_denied(self):
        def private_answer(_host, port, type=socket.SOCK_STREAM):
            return [(socket.AF_INET, type, 6, "", ("127.0.0.1", port))]

        with self.assertRaisesRegex(PolicyDenied, "non_public_dns_answer"):
            evaluate_connect_request(
                b"CONNECT redirect-target.example:443 HTTP/1.1\r\nHost: redirect-target.example\r\n\r\n",
                private_answer,
            )
        with self.assertRaisesRegex(PolicyDenied, "connect_required"):
            evaluate_connect_request(
                b"GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\n\r\n",
                public_answer,
            )
        with self.assertRaisesRegex(PolicyDenied, "tls_required"):
            validate_client_hello(b"GET / HTTP/1.1", "public.example")
        with self.assertRaisesRegex(PolicyDenied, "sni_mismatch"):
            validate_client_hello(client_hello("public.example"), "redirect-target.example")


if __name__ == "__main__":
    unittest.main()
