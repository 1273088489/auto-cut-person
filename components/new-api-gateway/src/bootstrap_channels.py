"""Idempotent New API v0.8.4.2 channel bootstrap.

The executable manifest contains no credentials. Admin and provider tokens are
read from files only when an operation requires them, and are never included in
plans, diffs, exceptions, or output.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import sys
from typing import Any, Iterable, Mapping, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

from sanitizer import redact_string


COMPONENT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = COMPONENT_ROOT / "config" / "agnes-channels.json"
MANAGED_FIELDS = (
    "name",
    "tag",
    "type",
    "base_url",
    "models",
    "group",
    "model_mapping",
    "status",
    "weight",
    "priority",
    "auto_ban",
)


class BootstrapError(RuntimeError):
    """Raised for a safe, operator-actionable bootstrap failure."""


@dataclass(frozen=True)
class PlanItem:
    channel_id: str
    action: str
    channel_name: str
    channel_db_id: Optional[int] = None
    changes: tuple[str, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "channel_id": self.channel_id,
            "action": self.action,
            "channel_name": self.channel_name,
            "changes": list(self.changes),
        }
        if self.channel_db_id is not None:
            result["channel_db_id"] = self.channel_db_id
        return result


def load_manifest(path: Path = DEFAULT_MANIFEST) -> dict[str, Any]:
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BootstrapError("channel manifest is unreadable or invalid") from exc
    validate_manifest(manifest)
    return manifest


def validate_manifest(manifest: Any) -> None:
    if type(manifest) is not dict or manifest.get("schema_version") != 1:
        raise BootstrapError("unsupported channel manifest schema")
    release = manifest.get("release")
    if type(release) is not dict:
        raise BootstrapError("release record is missing")
    required_release = {
        "version": "v0.8.4.2",
        "source_commit": "2a1ed607380b34bd9a95572fd3aa3ccda9596d10",
        "health_path": "/api/status",
        "channel_api_path": "/api/channel/",
    }
    for field, expected in required_release.items():
        if release.get(field) != expected:
            raise BootstrapError(f"release field {field} does not match the reviewed runtime")
    image = release.get("image")
    if not isinstance(image, str) or "@sha256:" not in image:
        raise BootstrapError("New API image must be pinned by immutable digest")

    aliases = manifest.get("aliases")
    channels = manifest.get("channels")
    if type(aliases) is not dict or type(channels) is not list or not channels:
        raise BootstrapError("aliases and channels must be declared")
    expected_aliases = {
        "agnes-2.0-flash": ("llm", "Agnes-2.0-Flash"),
        "agnes-image-2.0-flash": ("image", "Agnes-Image-2.0-Flash"),
        "agnes-video-v2": ("video", "Agnes-Video-V2.0"),
    }
    if set(aliases) != set(expected_aliases):
        raise BootstrapError("model aliases differ from the reviewed v1 contract")
    for alias, (kind, upstream) in expected_aliases.items():
        if aliases[alias] != {"kind": kind, "upstream_model": upstream}:
            raise BootstrapError(f"model alias {alias} is ambiguous")

    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for channel in channels:
        if type(channel) is not dict:
            raise BootstrapError("channel entries must be objects")
        channel_id = _required_string(channel, "id")
        name = _required_string(channel, "name")
        if channel_id in seen_ids or name in seen_names:
            raise BootstrapError("channel IDs and names must be unique")
        seen_ids.add(channel_id)
        seen_names.add(name)
        models = channel.get("models")
        mapping = channel.get("model_mapping")
        if type(models) is not list or not models or type(mapping) is not dict:
            raise BootstrapError(f"channel {channel_id} has no executable model mapping")
        if set(models) != set(mapping):
            raise BootstrapError(f"channel {channel_id} model mapping is incomplete")
        for alias in models:
            if alias not in aliases or mapping[alias] != aliases[alias]["upstream_model"]:
                raise BootstrapError(f"channel {channel_id} has an unreviewed model mapping")
        if channel.get("type") != 1:
            raise BootstrapError("v0.8.4.2 Agnes LLM/Image channels must use OpenAI type 1")

    image_channels = [item for item in channels if item.get("id") == "agnes-image"]
    if len(image_channels) != 1:
        raise BootstrapError("exactly one Agnes image channel is required")
    request = image_channels[0].get("request")
    if type(request) is not dict or request.get("extra_body") != {"response_format": "url"}:
        raise BootstrapError("image response_format must be url inside extra_body")
    if "response_format" in request:
        raise BootstrapError("image response_format must not be a top-level request field")


def resolve_desired_channels(
    manifest: Mapping[str, Any], environment: Mapping[str, str] = os.environ
) -> list[dict[str, Any]]:
    desired: list[dict[str, Any]] = []
    for channel in manifest["channels"]:
        env_name = channel["base_url_env"]
        base_url = environment.get(env_name, "").strip()
        _validate_base_url(base_url, env_name)
        desired.append(
            {
                "channel_id": channel["id"],
                "name": channel["name"],
                "tag": channel["tag"],
                "type": channel["type"],
                "base_url": base_url.rstrip("/"),
                "models": ",".join(channel["models"]),
                "group": channel["group"],
                "model_mapping": _canonical_json(channel["model_mapping"]),
                "status": channel["status"],
                "weight": channel["weight"],
                "priority": channel["priority"],
                "auto_ban": channel["auto_ban"],
            }
        )
    return desired


def plan_channels(
    desired_channels: Iterable[Mapping[str, Any]], existing_channels: Iterable[Mapping[str, Any]]
) -> list[PlanItem]:
    existing = [item for item in existing_channels if type(item) is dict]
    plans: list[PlanItem] = []
    for desired in desired_channels:
        matches = [
            item
            for item in existing
            if item.get("name") == desired["name"] or item.get("tag") == desired["tag"]
        ]
        unique_ids = {item.get("id") for item in matches}
        if len(matches) > 1 or len(unique_ids) > 1:
            raise BootstrapError(f"managed channel identity is ambiguous for {desired['channel_id']}")
        if not matches:
            plans.append(PlanItem(desired["channel_id"], "create", desired["name"]))
            continue
        current = matches[0]
        channel_db_id = current.get("id")
        if not isinstance(channel_db_id, int) or isinstance(channel_db_id, bool):
            raise BootstrapError("New API channel response is missing a numeric id")
        changes = tuple(
            field
            for field in MANAGED_FIELDS
            if _normalize_field(field, current.get(field)) != _normalize_field(field, desired.get(field))
        )
        plans.append(
            PlanItem(
                desired["channel_id"],
                "update" if changes else "noop",
                desired["name"],
                channel_db_id,
                changes,
            )
        )
    return plans


def reconcile_channels(
    client: Any,
    desired_channels: list[dict[str, Any]],
    *,
    apply: bool,
    provider_key_file: Optional[Path] = None,
    rotate_key: bool = False,
) -> list[PlanItem]:
    existing = client.list_channels()
    plans = plan_channels(desired_channels, existing)
    if not apply:
        return plans
    provider_key: Optional[str] = None
    if any(item.action == "create" for item in plans) or rotate_key:
        if provider_key_file is None:
            raise BootstrapError("provider channel key file is required for create or rotation")
        provider_key = read_secret(provider_key_file, "provider channel key")
    desired_by_id = {item["channel_id"]: item for item in desired_channels}
    for plan in plans:
        desired = dict(desired_by_id[plan.channel_id])
        desired.pop("channel_id", None)
        if plan.action == "create":
            desired["key"] = provider_key
            client.create_channel(desired)
        elif plan.action == "update":
            desired["id"] = plan.channel_db_id
            if rotate_key:
                desired["key"] = provider_key
            client.update_channel(desired)
        elif plan.action == "noop" and rotate_key:
            client.update_channel({"id": plan.channel_db_id, "key": provider_key})
    return plans


class NewApiAdminClient:
    """Minimal client for the reviewed v0.8.4.2 channel admin API."""

    def __init__(self, base_url: str, user_id: int, token: str, timeout_seconds: float = 10.0):
        self.base_url = base_url.rstrip("/")
        self.user_id = user_id
        self.token = token
        self.timeout_seconds = timeout_seconds

    def list_channels(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        page = 1
        while True:
            payload = self._request("GET", "/api/channel/?" + urlencode({"p": page, "page_size": 100}))
            data = payload.get("data")
            if type(data) is not dict or type(data.get("items")) is not list:
                raise BootstrapError("New API channel list response has an unsupported schema")
            items = [item for item in data["items"] if type(item) is dict]
            result.extend(items)
            total = data.get("total")
            if not isinstance(total, int) or len(result) >= total or not items:
                return result
            page += 1
            if page > 1000:
                raise BootstrapError("New API channel pagination exceeded the safety limit")

    def create_channel(self, channel: Mapping[str, Any]) -> None:
        self._request("POST", "/api/channel/", channel)

    def update_channel(self, channel: Mapping[str, Any]) -> None:
        self._request("PUT", "/api/channel/", channel)

    def _request(
        self, method: str, path: str, payload: Optional[Mapping[str, Any]] = None
    ) -> dict[str, Any]:
        body = None if payload is None else _canonical_json(payload).encode("utf-8")
        request = Request(self.base_url + path, data=body, method=method)
        request.add_header("Accept", "application/json")
        request.add_header("Authorization", "Bearer " + self.token)
        request.add_header("New-Api-User", str(self.user_id))
        if body is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urlopen(request, timeout=self.timeout_seconds) as response:
                raw = response.read(1024 * 1024)
        except HTTPError as exc:
            raise BootstrapError(f"New API admin request failed with HTTP {exc.code}") from None
        except (URLError, TimeoutError, OSError) as exc:
            raise BootstrapError("New API admin endpoint is unavailable") from exc
        try:
            decoded = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise BootstrapError("New API admin response is not valid JSON") from exc
        if type(decoded) is not dict or decoded.get("success") is not True:
            message = decoded.get("message") if type(decoded) is dict else None
            safe = redact_string(message, 200) if isinstance(message, str) else "request rejected"
            raise BootstrapError("New API admin request failed: " + safe)
        return decoded


def read_secret(path: Path, label: str) -> str:
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise BootstrapError(f"{label} file is unreadable") from exc
    if not value:
        raise BootstrapError(f"{label} file is empty")
    return value


def _client_from_environment(environment: Mapping[str, str]) -> NewApiAdminClient:
    base_url = environment.get("NEW_API_ADMIN_URL", "").strip()
    _validate_base_url(base_url, "NEW_API_ADMIN_URL")
    raw_user_id = environment.get("NEW_API_ADMIN_USER_ID", "").strip()
    try:
        user_id = int(raw_user_id)
    except ValueError as exc:
        raise BootstrapError("NEW_API_ADMIN_USER_ID must be an integer") from exc
    if user_id <= 0:
        raise BootstrapError("NEW_API_ADMIN_USER_ID must be positive")
    token_path = environment.get("NEW_API_ADMIN_TOKEN_FILE", "").strip()
    if not token_path:
        raise BootstrapError("NEW_API_ADMIN_TOKEN_FILE is required")
    token = read_secret(Path(token_path), "New API admin token")
    return NewApiAdminClient(base_url, user_id, token)


def _validate_base_url(value: str, name: str) -> None:
    try:
        parsed = urlsplit(value)
    except ValueError as exc:
        raise BootstrapError(f"{name} is not a valid URL") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise BootstrapError(f"{name} must be a credential-free HTTP(S) URL")
    if parsed.query or parsed.fragment:
        raise BootstrapError(f"{name} must not contain a query or fragment")


def _normalize_field(field: str, value: Any) -> Any:
    if field in {"weight", "priority", "auto_ban"} and value is None:
        return 0
    if field in {"base_url", "models", "group", "model_mapping", "name", "tag"}:
        return "" if value is None else str(value)
    return value


def _required_string(source: Mapping[str, Any], field: str) -> str:
    value = source.get(field)
    if not isinstance(value, str) or not value.strip():
        raise BootstrapError(f"channel {field} must be a non-empty string")
    return value.strip()


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Reconcile AUTO-cut Agnes channels in New API")
    parser.add_argument("command", choices=("check", "diff", "apply"))
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--rotate-key", action="store_true")
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest(args.manifest)
        desired = resolve_desired_channels(manifest)
        if args.command == "check":
            print(_canonical_json({"ok": True, "release": manifest["release"]["version"], "channels": len(desired)}))
            return 0
        client = _client_from_environment(os.environ)
        key_file_value = os.environ.get("AGNES_CHANNEL_KEY_FILE", "").strip()
        plans = reconcile_channels(
            client,
            desired,
            apply=args.command == "apply",
            provider_key_file=Path(key_file_value) if key_file_value else None,
            rotate_key=args.rotate_key,
        )
        print(_canonical_json({"applied": args.command == "apply", "plan": [item.as_dict() for item in plans]}))
        return 0
    except BootstrapError as exc:
        print(_canonical_json({"ok": False, "error": str(exc)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
