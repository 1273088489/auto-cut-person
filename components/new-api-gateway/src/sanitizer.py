"""Bounded sanitizer backed by the shared versioned security policy."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit


REPOSITORY_POLICY_PATH = (
    Path(__file__).resolve().parents[2]
    / "contracts"
    / "security"
    / "v1"
    / "sanitizer-policy.json"
)
CONTAINER_POLICY_PATH = Path(__file__).resolve().parents[1] / "config" / "sanitizer-policy.json"
POLICY_PATH = REPOSITORY_POLICY_PATH if REPOSITORY_POLICY_PATH.is_file() else CONTAINER_POLICY_PATH
with POLICY_PATH.open(encoding="utf-8") as handle:
    SANITIZER_POLICY = json.load(handle)

_SENSITIVE_KEYS = frozenset(SANITIZER_POLICY["sensitive_keys"])
_SENSITIVE_KEY_SUFFIXES = _SENSITIVE_KEYS - {"key"}
_HEADER_CONTAINERS = frozenset(SANITIZER_POLICY["header_container_keys"])
_SAFE_HEADERS = frozenset(SANITIZER_POLICY["safe_headers"])
_SENSITIVE_QUERY_KEYS = frozenset(SANITIZER_POLICY["sensitive_query_keys"])
_SENSITIVE_QUERY_SUFFIXES = _SENSITIVE_QUERY_KEYS - {"key"}
_PUBLIC_ERROR_CODES = frozenset(SANITIZER_POLICY["public_error_codes"])
_PUBLIC_DETAIL_FIELDS = frozenset(SANITIZER_POLICY["public_detail_fields"])


def sanitize(value: Any) -> Any:
    """Return a diagnostic copy without invoking user-defined conversion hooks."""
    return _walk(value, 0, {"nodes": 0, "seen": set()})


def sanitize_headers(headers: Any) -> dict[str, Any]:
    if type(headers) is not dict:
        return {}
    result: dict[str, Any] = {}
    for name, value in headers.items():
        if isinstance(name, str) and name.lower() in _SAFE_HEADERS:
            result[name] = sanitize(value)
    return result


def sanitize_error_contract(error: Any, fallback_message: str = "Unexpected component failure") -> dict[str, Any]:
    source = error if type(error) is dict else _exception_fields(error)
    code = source.get("code") if type(source) is dict else None
    result: dict[str, Any] = {
        "code": code if code in _PUBLIC_ERROR_CODES else "INTERNAL_ERROR",
        "message": redact_string(
            source.get("message") if isinstance(source.get("message"), str) else fallback_message,
            SANITIZER_POLICY["limits"]["max_error_message_length"],
        )
        or fallback_message,
        "retryable": source.get("retryable") is True,
    }
    retry_after = source.get("retry_after_seconds")
    if isinstance(retry_after, int) and not isinstance(retry_after, bool) and 1 <= retry_after <= 86400:
        result["retry_after_seconds"] = retry_after
    request_id = source.get("request_id")
    if isinstance(request_id, str):
        result["request_id"] = redact_string(request_id, 128)
    details = _sanitize_details(source.get("details"))
    if details:
        result["details"] = details
    return result


def redact_string(value: Any, max_length: int | None = None) -> str:
    if not isinstance(value, str):
        return SANITIZER_POLICY["markers"]["unsupported"]
    result = _redact_pem(value)
    result = re.sub(r"https?://[^\s<>\"']+", lambda match: _sanitize_url(match.group(0)), result, flags=re.I)
    schemes = "|".join(re.escape(item) for item in SANITIZER_POLICY["credential_schemes"])
    result = re.sub(
        rf"\b({schemes})\s+[^\s,;]+",
        lambda match: f"{match.group(1)} {SANITIZER_POLICY['replacement']}",
        result,
        flags=re.I,
    )
    names = "|".join(re.escape(item) for item in SANITIZER_POLICY["assignment_names"])
    result = re.sub(
        rf"([\"'](?:{names})[\"']\s*:\s*[\"'])[^\"']*([\"'])",
        lambda match: f"{match.group(1)}{SANITIZER_POLICY['replacement']}{match.group(2)}",
        result,
        flags=re.I,
    )
    result = re.sub(
        rf"\b({names})(\s*[:=]\s*)(?:[\"'])?[^\s,;&?#\"'}}]+(?:[\"'])?",
        lambda match: f"{match.group(1)}{match.group(2)}{SANITIZER_POLICY['replacement']}",
        result,
        flags=re.I,
    )
    result = re.sub(
        r"\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b",
        SANITIZER_POLICY["replacement"],
        result,
    )
    for prefix in SANITIZER_POLICY["secret_prefixes"]:
        result = re.sub(
            rf"\b{re.escape(prefix)}[A-Za-z0-9_-]{{8,}}\b",
            SANITIZER_POLICY["replacement"],
            result,
        )
    result = re.sub(
        SANITIZER_POLICY["synthetic_canary_pattern"],
        SANITIZER_POLICY["replacement"],
        result,
    )
    limit = max_length or SANITIZER_POLICY["limits"]["max_string_length"]
    marker = SANITIZER_POLICY["markers"]["truncated"]
    if len(result) > limit:
        result = result[: max(0, limit - len(marker))] + marker
    return result


def _walk(value: Any, depth: int, context: dict[str, Any]) -> Any:
    context["nodes"] += 1
    if context["nodes"] > SANITIZER_POLICY["limits"]["max_nodes"]:
        return SANITIZER_POLICY["markers"]["nodes"]
    if isinstance(value, str):
        return redact_string(value)
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth >= SANITIZER_POLICY["limits"]["max_depth"]:
        return SANITIZER_POLICY["markers"]["depth"]
    identity = id(value)
    if identity in context["seen"]:
        return SANITIZER_POLICY["markers"]["cycle"]
    context["seen"].add(identity)
    try:
        if type(value) is list:
            return _sanitize_list(value, depth, context)
        if type(value) is dict:
            return _sanitize_dict(value, depth, context)
        if isinstance(value, BaseException):
            return _sanitize_exception(value, depth, context)
        return SANITIZER_POLICY["markers"]["non_plain"]
    finally:
        context["seen"].discard(identity)


def _sanitize_list(value: list[Any], depth: int, context: dict[str, Any]) -> list[Any]:
    limit = SANITIZER_POLICY["limits"]["max_array_items"]
    result = [_walk(item, depth + 1, context) for item in value[:limit]]
    if len(value) > limit:
        result[-1] = SANITIZER_POLICY["markers"]["array"]
    return result


def _sanitize_dict(value: dict[Any, Any], depth: int, context: dict[str, Any]) -> dict[str, Any]:
    items = list(value.items())
    limit = SANITIZER_POLICY["limits"]["max_object_keys"]
    truncated = len(items) > limit
    selected = items[: limit - 1 if truncated else limit]
    result: dict[str, Any] = {}
    for raw_key, child in selected:
        if not isinstance(raw_key, str):
            result[SANITIZER_POLICY["markers"]["unsupported"]] = SANITIZER_POLICY["markers"]["unsupported"]
            continue
        normalized_key = _normalize_key(raw_key)
        if _is_sensitive_key(normalized_key):
            result[raw_key] = SANITIZER_POLICY["replacement"]
        elif normalized_key in _HEADER_CONTAINERS or normalized_key.endswith("headers"):
            result[raw_key] = sanitize_headers(child)
        else:
            result[raw_key] = _walk(child, depth + 1, context)
    if truncated:
        result["_sanitizer"] = SANITIZER_POLICY["markers"]["object"]
    return result


def _sanitize_exception(value: BaseException, depth: int, context: dict[str, Any]) -> dict[str, Any]:
    source = _exception_fields(value)
    return {key: _walk(child, depth + 1, context) for key, child in source.items()}


def _exception_fields(value: Any) -> dict[str, Any]:
    if not isinstance(value, BaseException):
        return {}
    try:
        args = BaseException.args.__get__(value, BaseException)
    except Exception:
        return {"message": SANITIZER_POLICY["markers"]["accessor"]}
    result: dict[str, Any] = {}
    if args:
        result["message"] = args[0] if isinstance(args[0], str) else SANITIZER_POLICY["markers"]["unsupported"]
    else:
        result["message"] = type(value).__name__
    try:
        attributes = object.__getattribute__(value, "__dict__")
    except (AttributeError, TypeError):
        attributes = {}
    for key in ("code", "status", "statusCode", "retryable", "details"):
        if key in attributes:
            result[key] = attributes[key]
    return result


def _sanitize_details(details: Any) -> dict[str, Any]:
    if type(details) is not dict:
        return {}
    result: dict[str, Any] = {}
    for key, value in details.items():
        if len(result) >= SANITIZER_POLICY["limits"]["max_details"]:
            break
        if key not in _PUBLIC_DETAIL_FIELDS:
            continue
        if isinstance(value, str):
            result[key] = redact_string(value, 500)
        elif isinstance(value, (int, float, bool)):
            result[key] = value
    return result


def _sanitize_url(candidate: str) -> str:
    try:
        parsed = urlsplit(candidate)
        if not parsed.hostname:
            return "[REDACTED-URL]"
        host = parsed.hostname
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        if parsed.port:
            host = f"{host}:{parsed.port}"
    except ValueError:
        return "[REDACTED-URL]"
    netloc = host
    if parsed.username is not None or parsed.password is not None:
        netloc = f"{quote(SANITIZER_POLICY['replacement'], safe='')}@{host}"
    query = urlencode(
        [
            (key, SANITIZER_POLICY["replacement"] if _is_sensitive_query_key(_normalize_key(key)) else value)
            for key, value in parse_qsl(parsed.query, keep_blank_values=True)
        ],
        doseq=True,
        safe="[]",
    )
    return urlunsplit((parsed.scheme, netloc, parsed.path, query, parsed.fragment))


def _redact_pem(value: str) -> str:
    result = re.sub(
        r"-----?BEGIN [A-Z ]*PRIVATE KEY-----?[\s\S]*?-----?END [A-Z ]*PRIVATE KEY-----?",
        SANITIZER_POLICY["replacement"],
        value,
        flags=re.I,
    )
    return re.sub(
        r"\bBEGIN [A-Z ]*PRIVATE KEY\b[\s\S]*?\bEND [A-Z ]*PRIVATE KEY\b",
        SANITIZER_POLICY["replacement"],
        result,
        flags=re.I,
    )


def _normalize_key(value: Any) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value).lower())


def _is_sensitive_key(normalized_key: str) -> bool:
    return normalized_key in _SENSITIVE_KEYS or any(
        normalized_key.endswith(item) for item in _SENSITIVE_KEY_SUFFIXES
    )


def _is_sensitive_query_key(normalized_key: str) -> bool:
    return normalized_key in _SENSITIVE_QUERY_KEYS or any(
        normalized_key.endswith(item) for item in _SENSITIVE_QUERY_SUFFIXES
    )
