#!/usr/bin/env python3
import json
import sys


def fail(message):
    raise SystemExit(f"Compose policy check failed: {message}")


document = json.load(sys.stdin)
services = document.get("services", {})
networks = document.get("networks", {})

required_services = {
    "postgres", "redis", "minio", "minio-init", "new-api-postgres", "egress-proxy",
    "new-api", "gateway-adapter", "control-plane", "media-worker", "renderer", "web",
    "synthetic-provider"
}
missing_services = sorted(required_services - set(services))
if missing_services:
    fail(f"required full-stack services are missing: {missing_services}")

for name in ("app-internal", "gateway-internal", "gateway-upstream", "gateway-access", "egress-control", "synthetic-provider-net"):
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
    logging = service.get("logging", {})
    options = logging.get("options", {})
    if logging.get("driver") != "json-file" or options.get("max-size") != "10m" or options.get("max-file") != "3":
        fail(f"{name} must retain bounded json-file logging")

for name in ("control-plane", "media-worker", "renderer", "web"):
    service = services[name]
    if not service.get("read_only") or "ALL" not in service.get("cap_drop", []):
        fail(f"{name} must be read-only with all capabilities dropped")
    if not service.get("healthcheck", {}).get("test"):
        fail(f"{name} must publish a container health contract")

for name in ("control-plane", "media-worker", "web"):
    test = " ".join(str(value) for value in services[name].get("healthcheck", {}).get("test", []))
    if "/readyz" not in test:
        fail(f"{name} healthcheck must use readiness, not liveness")

root_object_secrets = {"minio_root_user", "minio_root_password"}
for name, service in services.items():
    mounted = {item if isinstance(item, str) else item.get("source") for item in service.get("secrets", [])}
    if mounted & root_object_secrets and name not in {"minio", "minio-init"}:
        fail(f"{name} receives a root object-store credential")

proxy = services.get("egress-proxy", {})
if not proxy.get("read_only") or "ALL" not in proxy.get("cap_drop", []):
    fail("egress-proxy must be read-only with all capabilities dropped")
if set(proxy.get("networks", {})) != {"gateway-upstream", "egress-control", "synthetic-provider-net", "egress-uplink"}:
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

synthetic = services.get("synthetic-provider", {})
if set(synthetic.get("networks", {})) != {"synthetic-provider-net"}:
    fail("synthetic-provider must remain isolated on its internal network")
if not synthetic.get("read_only") or "ALL" not in synthetic.get("cap_drop", []):
    fail("synthetic-provider must be read-only with all capabilities dropped")
if synthetic.get("ports"):
    fail("synthetic-provider must not publish a host port")
if synthetic.get("networks", {}).get("synthetic-provider-net", {}).get("ipv4_address") != "11.254.0.10":
    fail("synthetic-provider test address drifted")
if services.get("media-worker", {}).get("extra_hosts") != ["provider.invalid=11.254.0.10"]:
    fail("media-worker synthetic DNS preflight mapping drifted")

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

gateway = services.get("gateway-adapter", {})
expected_copy_vars = "WORKER_GATEWAY_TOKEN_FILE,NEW_API_GATEWAY_TOKEN_FILE,AGNES_VIDEO_API_KEY_FILE"
if gateway.get("environment", {}).get("AUTOCUT_COPY_SECRET_FILE_VARS") != expected_copy_vars:
    fail("gateway-adapter secret-copy allowlist drifted")
if set(gateway.get("cap_add", [])) != {"CHOWN", "DAC_READ_SEARCH", "SETGID", "SETUID"}:
    fail("gateway-adapter must retain only its startup secret-copy capabilities")
if "ALL" not in gateway.get("cap_drop", []):
    fail("gateway-adapter must drop all capabilities before startup additions")
secret_tmpfs = gateway.get("tmpfs", [])
if not any(item.startswith("/run/auto-cut-secrets:") and "mode=0700" in item for item in secret_tmpfs):
    fail("gateway-adapter private secret tmpfs is missing")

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
worker_build_contexts = services.get("media-worker", {}).get("build", {}).get("additional_contexts", {})
if worker_build_contexts.get("renderer_toolchain") != "service:renderer":
    fail("media-worker build must depend on the Compose renderer service toolchain")

print("Compose network and exposure policy passed.")
