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


VIDEO_STATUS_MAP = {
    "queued": "queued",
    "in_progress": "running",
    "completed": "succeeded",
    "failed": "failed",
}


class ContractError(ValueError):
    """Raised when a provider payload cannot satisfy the internal contract."""


@dataclass(frozen=True)
class NormalizedError:
    code: str
    message: str
    retryable: bool
    provider_status: Optional[int] = None

    def as_dict(self) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.provider_status is not None:
            result["provider_status"] = self.provider_status
        return result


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
    image_url: Optional[str] = None,
    duration: Optional[int] = None,
) -> Dict[str, Any]:
    """Build the custom Agnes Video submission body for ``POST /v1/videos``."""
    if not prompt.strip():
        raise ContractError("prompt must not be empty")
    body: Dict[str, Any] = {"model": model, "prompt": prompt}
    if image_url is not None:
        validate_provider_url(image_url)
        body["image_url"] = image_url
    if duration is not None:
        if duration <= 0:
            raise ContractError("duration must be positive")
        body["duration"] = duration
    return body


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
    if not isinstance(payload, Mapping):
        raise ContractError("video submission must be an object")
    data = payload.get("data")
    source: Mapping[str, Any] = data if isinstance(data, Mapping) else payload
    task_id = source.get("task_id") or payload.get("task_id")
    video_id = source.get("video_id") or payload.get("video_id")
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


def normalize_video_status(payload: Mapping[str, Any]) -> Dict[str, Any]:
    """Map Agnes status/result fields to the internal job state contract."""
    if not isinstance(payload, Mapping):
        raise ContractError("video poll response must be an object")
    # New API custom channels may wrap provider fields in ``data``. Keep root
    # fallbacks for the flat shape used by older Agnes responses.
    data = payload.get("data")
    source: Mapping[str, Any] = data if isinstance(data, Mapping) else payload
    raw_status = source.get("status") or source.get("state") or payload.get("status")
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
    result: Dict[str, Any] = {"status": VIDEO_STATUS_MAP[normalized_status]}
    if normalized_status == "completed":
        result_url = (
            source.get("result_url")
            or source.get("video_url")
            or source.get("url")
            or payload.get("result_url")
            or payload.get("video_url")
        )
        if not isinstance(result_url, str) or not result_url:
            raise ContractError("completed video is missing result URL")
        result["result_url"] = validate_provider_url(result_url)
    if normalized_status == "failed":
        error = source.get("error") or payload.get("error")
        result["error"] = normalize_error(error if isinstance(error, Mapping) else source)
    return result


def normalize_error(payload: Mapping[str, Any], provider_status: Optional[int] = None) -> Dict[str, Any]:
    """Normalize an upstream error without copying secrets or raw payloads."""
    raw_code = payload.get("code") or payload.get("type") or "provider_error"
    raw_message = payload.get("message") or payload.get("error") or "Provider request failed"
    code = str(raw_code)[:80]
    message = str(raw_message)[:500]
    retryable = provider_status in (408, 409, 425, 429) or (provider_status is not None and provider_status >= 500)
    return NormalizedError(code, message, retryable, provider_status).as_dict()
