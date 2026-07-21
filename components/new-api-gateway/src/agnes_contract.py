"""Small, provider-facing contract helpers for the isolated New API gateway.

The helpers are deliberately transport agnostic: callers can use them with
their HTTP client or replay the same shapes from local fixtures. No provider
credentials or network behavior belongs in this module.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional
import ipaddress
from urllib.parse import quote, urlsplit

from sanitizer import redact_string, sanitize_error_contract


VIDEO_STATUS_MAP = {
    "queued": "queued",
    "in_progress": "in_progress",
    # Provider completion is output-ready only. The Worker owns the later
    # validated private-persistence transition to product ``succeeded``.
    "completed": "completed",
    "failed": "failed",
}

MODEL_ALIASES = {
    "agnes-2.0-flash": "Agnes-2.0-Flash",
    "agnes-image-2.0-flash": "Agnes-Image-2.0-Flash",
    "agnes-video-v2.0": "Agnes-Video-V2.0",
}


class ContractError(ValueError):
    """Raised when a provider payload cannot satisfy the internal contract."""


@dataclass(frozen=True)
class NormalizedError:
    code: str
    message: str
    retryable: bool

    def as_dict(self) -> Dict[str, Any]:
        return {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }


def build_chat_request(
    messages: list[Mapping[str, Any]],
    *,
    model: str = "agnes-2.0-flash",
    stream: bool = False,
    extra_body: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """Build the OpenAI-compatible request sent to New API."""
    if not messages:
        raise ContractError("messages must contain at least one item")
    body: Dict[str, Any] = {"model": model, "messages": list(messages), "stream": stream}
    if extra_body:
        body["extra_body"] = dict(extra_body)
    return body


def build_image_request(
    prompt: str,
    *,
    model: str = "agnes-image-2.0-flash",
    response_format: str = "url",
    extra_body: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """Build an image request while preserving ``response_format`` in extra_body.

    Agnes expects this compatibility field under ``extra_body``. Keeping it
    there avoids New API dropping the provider-specific option.
    """
    if not prompt.strip():
        raise ContractError("prompt must not be empty")
    body: Dict[str, Any] = {"model": model, "prompt": prompt}
    provider_options = dict(extra_body or {})
    provider_options["response_format"] = response_format
    body["extra_body"] = provider_options
    return body


def build_video_request(
    prompt: str,
    *,
    model: str = "agnes-video-v2.0",
    image: Optional[str] = None,
    num_frames: Optional[int] = None,
    frame_rate: Optional[int] = None,
) -> Dict[str, Any]:
    """Build the custom Agnes Video submission body for ``POST /v1/videos``."""
    if not prompt.strip():
        raise ContractError("prompt must not be empty")
    body: Dict[str, Any] = {"model": model, "prompt": prompt}
    if image is not None:
        validate_provider_url(image)
        body["image"] = image
        body["extra_body"] = {"image": image}
    if type(num_frames) is not int or not 1 <= num_frames <= 36_000:
        raise ContractError("num_frames must be a positive integer")
    if type(frame_rate) is not int or not 1 <= frame_rate <= 120:
        raise ContractError("frame_rate must be a positive integer")
    body["num_frames"] = num_frames
    body["frame_rate"] = frame_rate
    return body


def upstream_model(alias: str, expected_kind: Optional[str] = None) -> str:
    """Resolve the single reviewed internal alias to its upstream model ID."""
    if alias not in MODEL_ALIASES:
        raise ContractError("unsupported model alias")
    if expected_kind is not None:
        prefix_by_kind = {
            "llm": "agnes-2.0-flash",
            "image": "agnes-image-2.0-flash",
            "video": "agnes-video-v2.0",
        }
        if prefix_by_kind.get(expected_kind) != alias:
            raise ContractError("model alias does not support requested capability")
    return MODEL_ALIASES[alias]


def validate_provider_url(value: str) -> str:
    """Validate a provider media URL before it can reach a downloader.

    The adapter never downloads this URL itself, but validating at the contract
    boundary prevents an untrusted provider payload from becoming an SSRF
    primitive in the media worker. DNS rebinding protection must also be
    enforced by the worker at connect time.
    """
    if not isinstance(value, str) or not value or any(ord(char) < 32 for char in value):
        raise ContractError("provider URL is malformed")
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
    except ValueError as exc:
        raise ContractError("provider URL is malformed") from exc
    if parsed.scheme != "https" or not hostname or parsed.username or parsed.password:
        raise ContractError("provider URL must be an HTTPS URL without credentials")
    normalized_host = hostname.rstrip(".").lower()
    if normalized_host == "localhost" or normalized_host.endswith(".localhost") or normalized_host.endswith(".local"):
        raise ContractError("provider URL points to a local host")
    try:
        address = ipaddress.ip_address(normalized_host)
    except ValueError:
        address = None
    if address is not None and (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_multicast
        or address.is_unspecified
    ):
        raise ContractError("provider URL points to a non-public address")
    return value


def parse_video_submission(payload: Mapping[str, Any]) -> Dict[str, str]:
    """Extract both IDs returned by Agnes' video submission response."""
    if type(payload) is not dict:
        raise ContractError("video submission must be a plain object")
    data = payload.get("data")
    source: Mapping[str, Any] = data if type(data) is dict else payload
    task_id = _first_not_none(source.get("task_id"), payload.get("task_id"))
    video_id = _first_not_none(source.get("video_id"), payload.get("video_id"))
    if not isinstance(task_id, str) or not task_id.strip():
        raise ContractError("video submission is missing task_id")
    if not isinstance(video_id, str) or not video_id.strip():
        raise ContractError("video submission is missing video_id")
    return {"task_id": task_id.strip(), "video_id": video_id.strip()}


def video_poll_path(video_id: str) -> str:
    """Return the escaped Agnes polling path for a stored video ID."""
    if not isinstance(video_id, str) or not video_id.strip():
        raise ContractError("video_id must not be empty")
    return "/agnesapi?video_id=" + quote(video_id.strip(), safe="")


def normalize_video_status(
    payload: Mapping[str, Any], *, expected_video_id: Optional[str] = None
) -> Dict[str, Any]:
    """Normalize Agnes poll fields without promoting output-ready to success."""
    if type(payload) is not dict:
        raise ContractError("video poll response must be a plain object")
    # New API custom channels may wrap provider fields in ``data``. Keep root
    # fallbacks for the flat shape used by older Agnes responses.
    data = payload.get("data")
    source: Mapping[str, Any] = data if type(data) is dict else payload
    raw_status = _first_not_none(source.get("status"), source.get("state"), payload.get("status"))
    if not isinstance(raw_status, str):
        raise ContractError("unsupported video status")
    normalized_status = raw_status.strip().lower().replace("-", "_").replace(" ", "_")
    # Accept the common spelling used by some gateway versions while keeping
    # the published Agnes states as the canonical contract.
    normalized_status = {"processing": "in_progress", "running": "in_progress"}.get(
        normalized_status, normalized_status
    )
    if normalized_status not in VIDEO_STATUS_MAP:
        raise ContractError("unsupported video status")
    response_video_id = _first_not_none(source.get("video_id"), payload.get("video_id"))
    if not isinstance(response_video_id, str) or not response_video_id.strip():
        raise ContractError("video poll response is missing video_id")
    response_video_id = response_video_id.strip()
    if expected_video_id is not None and response_video_id != expected_video_id:
        raise ContractError("video poll response does not match requested video_id")
    result: Dict[str, Any] = {
        "video_id": response_video_id,
        "status": VIDEO_STATUS_MAP[normalized_status],
    }
    if normalized_status == "completed":
        metadata = source.get("metadata") if type(source.get("metadata")) is dict else {}
        result_url = _first_not_none(
            metadata.get("url"),
            source.get("result_url"),
            source.get("video_url"),
            source.get("url"),
            payload.get("result_url"),
            payload.get("video_url"),
        )
        if not isinstance(result_url, str) or not result_url:
            raise ContractError("completed video is missing result URL")
        result["result_url"] = validate_provider_url(result_url)
        projected_metadata: Dict[str, Any] = {}
        size = metadata.get("size")
        if type(size) is dict and type(size.get("width")) is int and type(size.get("height")) is int and 1 <= size["width"] <= 16_384 and 1 <= size["height"] <= 16_384:
            projected_metadata["width"] = size["width"]
            projected_metadata["height"] = size["height"]
        seconds = metadata.get("seconds")
        if type(seconds) in {int, float} and not isinstance(seconds, bool) and 0 < seconds <= 300:
            projected_metadata["duration_seconds"] = seconds
        if projected_metadata:
            result["metadata"] = projected_metadata
    if normalized_status == "failed":
        error = _first_not_none(source.get("error"), payload.get("error"))
        result["error"] = normalize_error(error if isinstance(error, Mapping) else source)
    return result


def normalize_error(payload: Mapping[str, Any], provider_status: Optional[int] = None) -> Dict[str, Any]:
    """Normalize an upstream error without copying secrets or raw payloads."""
    source = payload if type(payload) is dict else {}
    raw_code = _first_not_none(source.get("code"), source.get("type"))
    raw_message = _first_not_none(source.get("message"), source.get("error"))
    retryable_hint = source.get("retryable") is True
    code, retryable, fallback = _public_provider_error(raw_code, provider_status, retryable_hint)
    message = (
        fallback
        if provider_status in {401, 403}
        else redact_string(raw_message, 500) if isinstance(raw_message, str) else fallback
    )
    return sanitize_error_contract(NormalizedError(code, message or fallback, retryable).as_dict(), fallback)


def _public_provider_error(raw_code: Any, provider_status: Optional[int], retryable_hint: bool) -> tuple[str, bool, str]:
    normalized = raw_code.strip().lower().replace("-", "_").replace(" ", "_") if isinstance(raw_code, str) else ""
    if provider_status == 429 or normalized in {"rate_limit", "rate_limited", "rate_limit_error"}:
        return "RATE_LIMITED", True, "Provider rate limit was reached"
    if provider_status == 408 or normalized in {"provider_timeout", "timeout", "timeout_error"}:
        return "PROVIDER_TIMEOUT", True, "Provider operation timed out"
    if provider_status in {401, 403}:
        if retryable_hint:
            return "PROVIDER_UNAVAILABLE", True, "Provider request was rejected"
        return "PROVIDER_REJECTED", False, "Provider request was rejected"
    if provider_status in {409, 425} or (provider_status is not None and provider_status >= 500):
        return "PROVIDER_UNAVAILABLE", True, "Provider is unavailable"
    if retryable_hint or normalized in {"unavailable", "temporarily_unavailable"}:
        return "PROVIDER_UNAVAILABLE", True, "Provider is unavailable"
    return "PROVIDER_REJECTED", False, "Provider rejected the request"


def _first_not_none(*values: Any) -> Any:
    for value in values:
        if value is not None:
            return value
    return None
