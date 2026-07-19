#!/usr/bin/env python3
import json
import sys


def fail(message):
    raise SystemExit(f"Compose policy check failed: {message}")


document = json.load(sys.stdin)
services = document.get("services", {})
networks = document.get("networks", {})

for name in ("app-internal", "gateway-internal", "gateway-upstream", "gateway-access", "egress-control"):
    if not networks.get(name, {}).get("internal"):
        fail(f"{name} must remain internal")
if networks.get("egress-uplink", {}).get("internal"):
    fail("egress-uplink must provide the proxy's only uplink")

uplink_members = sorted(
    name for name, service in services.items()
    if "egress-uplink" in service.get("networks", {})
)
if uplink_members != ["egress-proxy"]:
    fail(f"unexpected egress-uplink members: {uplink_members}")

for name, service in services.items():
    for port in service.get("ports", []):
        if port.get("host_ip") != "127.0.0.1":
            fail(f"{name} publishes a non-loopback port")

proxy = services.get("egress-proxy", {})
if not proxy.get("read_only") or "ALL" not in proxy.get("cap_drop", []):
    fail("egress-proxy must be read-only with all capabilities dropped")
if set(proxy.get("networks", {})) != {"gateway-upstream", "egress-control", "egress-uplink"}:
    fail("egress-proxy network membership drifted")

expected_memberships = {
    "new-api": {"gateway-internal", "gateway-upstream"},
    "gateway-adapter": {"gateway-upstream", "gateway-access"},
    "media-worker": {"app-internal", "gateway-access", "egress-control"},
}
for name, expected in expected_memberships.items():
    actual = set(services.get(name, {}).get("networks", {}))
    if actual != expected:
        fail(f"{name} network membership drifted: {sorted(actual)}")

database_aliases = services.get("new-api-postgres", {}).get("networks", {}).get("gateway-internal", {}).get("aliases", [])
if "new-api-db" not in database_aliases:
    fail("NXT-007 New API database service alias is missing")

for name in ("new-api", "gateway-adapter"):
    service = services.get(name, {})
    environment = service.get("environment", {})
    if environment.get("HTTPS_PROXY") != "http://egress-proxy:3128":
        fail(f"{name} does not use controlled HTTPS egress")
    if "HTTP_PROXY" in environment or "ALL_PROXY" in environment:
        fail(f"{name} permits a broader proxy protocol")
    depends = service.get("depends_on", {}).get("egress-proxy", {})
    if depends.get("condition") != "service_healthy":
        fail(f"{name} must wait for egress-proxy health")

if "@sha256:" not in services.get("new-api", {}).get("image", ""):
    fail("New API image must retain the NXT-007 reviewed digest")
if set(services.get("control-plane", {}).get("networks", {})) != {"app-internal"}:
    fail("control-plane network boundary drifted")
if "egress-uplink" in services.get("media-worker", {}).get("networks", {}):
    fail("media-worker may not receive a direct uplink")
worker_environment = services.get("media-worker", {}).get("environment", {})
if worker_environment.get("HTTPS_PROXY") != "http://egress-proxy:3128":
    fail("media-worker does not use controlled HTTPS egress")
if "NODE_USE_ENV_PROXY" in worker_environment:
    fail("media-worker must use its explicit SafeHttpDownloader connector")

print("Compose network and exposure policy passed.")
