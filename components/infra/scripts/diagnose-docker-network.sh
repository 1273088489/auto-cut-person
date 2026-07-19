#!/bin/sh
set -u

registry_host=${DOCKER_REGISTRY_DIAGNOSTIC_HOST:-registry-1.docker.io}

without_proxy() {
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
    -u http_proxy -u https_proxy -u all_proxy "$@"
}

dns_count() {
  family=$1
  getent "$family" "$registry_host" 2>/dev/null \
    | awk '{print $1}' \
    | LC_ALL=C sort -u \
    | wc -l \
    | tr -d ' '
}

probe_https() {
  family=$1
  result=$(without_proxy curl --disable "$family" --noproxy '*' --silent --show-error \
    --output /dev/null --write-out 'status=%{http_code}' \
    --connect-timeout 5 --max-time 10 "https://$registry_host/v2/" 2>/dev/null) || result=status=unreachable
  printf '%s' "$result"
}

printf 'Docker network diagnostic (proxy values are neither read nor printed)\n'
printf 'host_dns_ipv4_answers=%s\n' "$(dns_count ahostsv4)"
printf 'host_dns_ipv6_answers=%s\n' "$(dns_count ahostsv6)"
printf 'host_direct_ipv4_https=%s\n' "$(probe_https -4)"
printf 'host_direct_ipv6_https=%s\n' "$(probe_https -6)"

if without_proxy docker version --format '{{if .Server}}available{{else}}unavailable{{end}}' >/dev/null 2>&1; then
  printf 'docker_daemon=available\n'
else
  printf 'docker_daemon=unavailable\n'
fi

printf '%s\n' 'Expected Docker Hub liveness is status=401. This script makes no host changes.'
