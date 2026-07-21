#!/usr/bin/env python3
import json
import ipaddress
import sys


def fail(message):
    raise SystemExit(f"Compose policy check failed: {message}")


arguments = set(sys.argv[1:])
if arguments - {"--manual", "--real-provider"}:
    fail("usage: check-compose.py [--manual] [--real-provider]")
manual_mode = "--manual" in arguments
real_provider_mode = "--real-provider" in arguments

document = json.load(sys.stdin)
services = document.get("services", {})
networks = document.get("networks", {})

required_services = {
    "postgres", "redis", "minio", "minio-init", "object-gateway", "new-api-postgres", "egress-proxy",
    "new-api", "gateway-adapter", "control-plane", "media-worker", "renderer", "web",
    "synthetic-provider"
}
if real_provider_mode:
    required_services.remove("synthetic-provider")
missing_services = sorted(required_services - set(services))
if missing_services:
    fail(f"required full-stack services are missing: {missing_services}")

internal_networks = ["app-internal", "gateway-internal", "gateway-upstream", "gateway-access", "egress-control"]
if not real_provider_mode:
    internal_networks.append("synthetic-provider-net")
for name in internal_networks:
    if not networks.get(name, {}).get("internal"):
        fail(f"{name} must remain internal")
if networks.get("egress-uplink", {}).get("internal"):
    fail("egress-uplink must provide the proxy's only uplink")

manual_members = sorted(
    name for name, service in services.items()
    if "manual-host-access" in service.get("networks", {})
)
object_gateway_cors = services.get("object-gateway", {}).get("environment", {}).get("OBJECT_GATEWAY_CORS_ORIGINS", "")
if "*" in [origin.strip() for origin in object_gateway_cors.split(",")]:
    fail("object gateway CORS must not use a wildcard origin")
if manual_mode:
    if networks.get("manual-host-access", {}).get("internal"):
        fail("manual-host-access must permit local loopback publishing")
    if manual_members != ["object-gateway", "web"]:
        fail(f"unexpected manual-host-access members: {manual_members}")
    web_ports = services.get("web", {}).get("ports", [])
    if len(web_ports) != 1 or object_gateway_cors != f"http://127.0.0.1:{web_ports[0].get('published')}":
        fail("manual object gateway CORS origin must match the loopback Web origin")
else:
    if "manual-host-access" in networks or manual_members:
        fail("manual-host-access is allowed only in the manual override")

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

renderer = services.get("renderer", {})
renderer_entrypoint = " ".join(str(value) for value in renderer.get("entrypoint", []))
if "src/runtime.js" not in renderer_entrypoint or "idle" in renderer_entrypoint:
    fail("renderer must run the lease-backed runtime, not an idle placeholder")
if renderer.get("environment", {}).get("CONTROL_PLANE_SERVICE_TOKEN_FILE") != "/run/secrets/control_plane_renderer_token":
    fail("renderer must use its dedicated Control Plane service identity")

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
proxy_networks = {"gateway-upstream", "egress-control", "egress-uplink"}
if not real_provider_mode:
    proxy_networks.add("synthetic-provider-net")
if set(proxy.get("networks", {})) != proxy_networks:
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
if real_provider_mode:
    if synthetic:
        fail("real-provider profile must not start synthetic-provider")
else:
    if set(synthetic.get("networks", {})) != {"synthetic-provider-net"}:
        fail("synthetic-provider must remain isolated on its internal network")
    if not synthetic.get("read_only") or "ALL" not in synthetic.get("cap_drop", []):
        fail("synthetic-provider must be read-only with all capabilities dropped")
    if synthetic.get("ports"):
        fail("synthetic-provider must not publish a host port")
    synthetic_ip = synthetic.get("networks", {}).get("synthetic-provider-net", {}).get("ipv4_address")
    try:
        parsed_synthetic_ip = ipaddress.ip_address(synthetic_ip)
    except ValueError:
        fail("synthetic-provider test address is invalid")
    if parsed_synthetic_ip.is_private or parsed_synthetic_ip.is_loopback or parsed_synthetic_ip.is_reserved:
        fail("synthetic-provider test address must remain outside private and special-use ranges")
    if services.get("media-worker", {}).get("extra_hosts") != [f"provider.invalid={synthetic_ip}"]:
        fail("media-worker synthetic DNS preflight mapping drifted")
    subnet = networks.get("synthetic-provider-net", {}).get("ipam", {}).get("config", [{}])[0].get("subnet")
    try:
        if parsed_synthetic_ip not in ipaddress.ip_network(subnet, strict=False):
            fail("synthetic-provider address is outside its isolated subnet")
    except ValueError:
        fail("synthetic-provider subnet is invalid")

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
expected_copy_vars = "WORKER_GATEWAY_TOKEN_FILE,NEW_API_GATEWAY_TOKEN_FILE,AGNES_VIDEO_API_KEY_FILE,DEEPSEEK_API_KEY_FILE"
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

if real_provider_mode:
    real_secrets = {"agnes_video_api_key", "deepseek_api_key"}
    gateway_secrets = {item if isinstance(item, str) else item.get("source") for item in gateway.get("secrets", [])}
    if gateway_secrets != {"worker_gateway_token", "new_api_gateway_token", *real_secrets}:
        fail("real gateway-adapter must mount only its two real Provider keys and internal tokens")
    gateway_environment = gateway.get("environment", {})
    if gateway_environment.get("AGNES_VIDEO_BASE_URL") != "https://apihub.agnes-ai.com":
        fail("real Agnes base URL must not include /v1")
    command = services.get("egress-proxy", {}).get("command", [])
    command_text = " ".join(str(item) for item in command)
    for host in ("api.deepseek.com", "apihub.agnes-ai.com"):
        if host not in command_text:
            fail(f"real egress allowlist is missing {host}")
    if services.get("media-worker", {}).get("extra_hosts"):
        fail("real media-worker must not retain synthetic DNS mapping")

print("Compose network and exposure policy passed.")
