"""Versioned Worker-to-Gateway runtime for Agnes LLM, image, and video.

The raw New API admin/web surface is never exposed to the Worker. This adapter
publishes a small authenticated internal API, preserves idempotency for submit
operations, applies bounded upstream timeouts, and emits only normalized errors.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import queue
import re
import select
import socket
import sqlite3
import sys
import threading
from typing import Any, Callable, Mapping, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen
from uuid import uuid4

from agnes_contract import (
    ContractError,
    build_chat_request,
    build_image_request,
    build_video_request,
    normalize_error,
    normalize_video_status,
    parse_video_submission,
    upstream_model,
    validate_provider_url,
    video_poll_path,
)
from sanitizer import sanitize_error_contract


MAX_BODY_BYTES = 1024 * 1024
MAX_UPSTREAM_BYTES = 2 * 1024 * 1024
REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


class RuntimeConfigError(RuntimeError):
    pass


def _load_deepseek_channel() -> Mapping[str, Any]:
    path = Path(__file__).resolve().parents[1] / "config" / "deepseek-channel.json"
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeConfigError("DeepSeek channel registry is unavailable") from exc
    expected = {"provider": "deepseek", "base_url": "https://api.deepseek.com", "path": "/chat/completions", "model": "deepseek-v4-flash", "max_output_tokens": 32768}
    if type(value) is not dict or any(value.get(key) != item for key, item in expected.items()):
        raise RuntimeConfigError("DeepSeek channel registry is invalid")
    return value


DEEPSEEK_CHANNEL = _load_deepseek_channel()
DEEPSEEK_BASE_URL = DEEPSEEK_CHANNEL["base_url"]
DEEPSEEK_MODEL = DEEPSEEK_CHANNEL["model"]
DEEPSEEK_MAX_OUTPUT_TOKENS = DEEPSEEK_CHANNEL["max_output_tokens"]


class UpstreamFailure(RuntimeError):
    def __init__(
        self,
        status: Optional[int],
        payload: Mapping[str, Any],
        retry_after_seconds: Optional[int] = None,
    ):
        super().__init__("upstream request failed")
        self.status = status
        self.payload = dict(payload) if type(payload) is dict else {}
        self.retry_after_seconds = retry_after_seconds


class OutputValidationFailure(RuntimeError):
    pass


class RequestCancelled(RuntimeError):
    pass


@dataclass(frozen=True)
class GatewayResponse:
    status: int
    body: dict[str, Any]
    headers: Mapping[str, str] | None = None


@dataclass(frozen=True)
class GatewayConfig:
    worker_token_file: Path
    new_api_token_file: Path
    agnes_video_key_file: Path
    deepseek_api_key_file: Path
    new_api_base_url: str
    agnes_video_base_url: str
    state_db: Path
    upstream_timeout_seconds: float = 15.0
    listen_host: str = "0.0.0.0"
    listen_port: int = 8080

    @classmethod
    def from_environment(cls, environment: Mapping[str, str] = os.environ) -> "GatewayConfig":
        def required(name: str) -> str:
            value = environment.get(name, "").strip()
            if not value:
                raise RuntimeConfigError(f"{name} is required")
            return value

        try:
            timeout = float(environment.get("GATEWAY_UPSTREAM_TIMEOUT_SECONDS", "15"))
            port = int(environment.get("GATEWAY_PORT", "8080"))
        except ValueError as exc:
            raise RuntimeConfigError("gateway timeout and port must be numeric") from exc
        if not 0.1 <= timeout <= 120:
            raise RuntimeConfigError("gateway upstream timeout must be between 0.1 and 120 seconds")
        if not 1 <= port <= 65535:
            raise RuntimeConfigError("gateway port is out of range")
        config = cls(
            worker_token_file=Path(required("WORKER_GATEWAY_TOKEN_FILE")),
            new_api_token_file=Path(required("NEW_API_GATEWAY_TOKEN_FILE")),
            agnes_video_key_file=Path(required("AGNES_VIDEO_API_KEY_FILE")),
            deepseek_api_key_file=Path(required("DEEPSEEK_API_KEY_FILE")),
            new_api_base_url=required("NEW_API_UPSTREAM_BASE_URL").rstrip("/"),
            agnes_video_base_url=required("AGNES_VIDEO_BASE_URL").rstrip("/"),
            state_db=Path(environment.get("GATEWAY_STATE_DB", "/var/lib/auto-cut-gateway/runtime.sqlite3")),
            upstream_timeout_seconds=timeout,
            listen_host=environment.get("GATEWAY_HOST", "0.0.0.0"),
            listen_port=port,
        )
        config.validate()
        return config

    def validate(self) -> None:
        _validate_base_url(self.new_api_base_url, "NEW_API_UPSTREAM_BASE_URL")
        _validate_base_url(self.agnes_video_base_url, "AGNES_VIDEO_BASE_URL")


class IdempotencyStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=5)
        connection.execute("PRAGMA journal_mode=WAL")
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS idempotency_records (
                    scope TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    fingerprint TEXT NOT NULL,
                    state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
                    response_status INTEGER,
                    response_json TEXT,
                    PRIMARY KEY (scope, idempotency_key)
                )
                """
            )

    def reserve(self, scope: str, key: str, fingerprint: str) -> Optional[GatewayResponse]:
        with self._lock, self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT fingerprint, state, response_status, response_json FROM idempotency_records WHERE scope = ? AND idempotency_key = ?",
                (scope, key),
            ).fetchone()
            if row is None:
                connection.execute(
                    "INSERT INTO idempotency_records(scope, idempotency_key, fingerprint, state) VALUES (?, ?, ?, 'pending')",
                    (scope, key, fingerprint),
                )
                return None
            if not hmac.compare_digest(row[0], fingerprint):
                raise ContractError("idempotency key is already associated with another request")
            if row[1] != "completed" or row[2] is None or row[3] is None:
                raise ContractError("idempotency key has a pending or unknown Provider outcome")
            return GatewayResponse(row[2], json.loads(row[3]), {"Idempotent-Replay": "true"})

    def complete(self, scope: str, key: str, fingerprint: str, response: GatewayResponse) -> None:
        payload = _canonical_json(response.body)
        with self._lock, self._connect() as connection:
            cursor = connection.execute(
                "UPDATE idempotency_records SET state = 'completed', response_status = ?, response_json = ? WHERE scope = ? AND idempotency_key = ? AND fingerprint = ? AND state = 'pending'",
                (response.status, payload, scope, key, fingerprint),
            )
            if cursor.rowcount != 1:
                raise sqlite3.IntegrityError("idempotency reservation could not be completed")

    def release(self, scope: str, key: str, fingerprint: str) -> None:
        with self._lock, self._connect() as connection:
            connection.execute(
                "DELETE FROM idempotency_records WHERE scope = ? AND idempotency_key = ? AND fingerprint = ? AND state = 'pending'",
                (scope, key, fingerprint),
            )

    def check(self) -> None:
        with self._connect() as connection:
            connection.execute("SELECT 1").fetchone()


class UrllibTransport:
    def request(
        self,
        method: str,
        url: str,
        *,
        token: str,
        body: Optional[Mapping[str, Any]],
        timeout_seconds: float,
        cancel_event: Optional[threading.Event] = None,
    ) -> dict[str, Any]:
        _raise_if_cancelled(cancel_event)
        if cancel_event is not None:
            return self._request_cancellable(
                method, url, token=token, body=body, timeout_seconds=timeout_seconds, cancel_event=cancel_event
            )
        return self._request_once(method, url, token=token, body=body, timeout_seconds=timeout_seconds)

    def _request_cancellable(
        self,
        method: str,
        url: str,
        *,
        token: str,
        body: Optional[Mapping[str, Any]],
        timeout_seconds: float,
        cancel_event: threading.Event,
    ) -> dict[str, Any]:
        outcome: queue.Queue[tuple[Optional[dict[str, Any]], Optional[Exception]]] = queue.Queue(maxsize=1)

        def run_request() -> None:
            try:
                outcome.put((self._request_once(method, url, token=token, body=body, timeout_seconds=timeout_seconds), None))
            except Exception as exc:
                outcome.put((None, exc))

        threading.Thread(target=run_request, daemon=True).start()
        while True:
            _raise_if_cancelled(cancel_event)
            try:
                result, failure = outcome.get(timeout=0.05)
            except queue.Empty:
                continue
            if failure is not None:
                raise failure
            _raise_if_cancelled(cancel_event)
            assert result is not None
            return result

    def _request_once(
        self,
        method: str,
        url: str,
        *,
        token: str,
        body: Optional[Mapping[str, Any]],
        timeout_seconds: float,
    ) -> dict[str, Any]:
        encoded = None if body is None else _canonical_json(body).encode("utf-8")
        request = Request(url, data=encoded, method=method)
        request.add_header("Accept", "application/json")
        request.add_header("Authorization", "Bearer " + token)
        if encoded is not None:
            request.add_header("Content-Type", "application/json")
        try:
            # Bearer credentials must never survive a redirect to another URL.
            with build_opener(_NoRedirect()).open(request, timeout=timeout_seconds) as response:
                raw = response.read(MAX_UPSTREAM_BYTES + 1)
                if len(raw) > MAX_UPSTREAM_BYTES:
                    raise UpstreamFailure(502, {"message": "Provider response exceeded the size limit"})
        except HTTPError as exc:
            raw = exc.read(MAX_UPSTREAM_BYTES)
            retry_after = _parse_retry_after_seconds(exc.headers.get("Retry-After"))
            if exc.code == 429 and retry_after is None:
                retry_after = 60
            raise UpstreamFailure(
                exc.code,
                _decode_json_object(raw),
                retry_after_seconds=retry_after,
            ) from None
        except (TimeoutError, URLError, OSError) as exc:
            reason = getattr(exc, "reason", None)
            if isinstance(exc, TimeoutError) or isinstance(reason, TimeoutError):
                raise TimeoutError("upstream deadline elapsed") from None
            raise UpstreamFailure(None, {"message": "Provider is unavailable", "retryable": True}) from None
        return _decode_json_object(raw)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


class GatewayApplication:
    def __init__(self, config: GatewayConfig, transport: Optional[Any] = None):
        config.validate()
        self.config = config
        self.transport = transport or UrllibTransport()
        self.idempotency = IdempotencyStore(config.state_db)
        self._idempotency_lock = threading.Lock()

    def handle(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        body: bytes = b"",
        cancel_event: Optional[threading.Event] = None,
    ) -> GatewayResponse:
        request_id = _request_id(headers)
        try:
            if method == "GET" and path == "/health/live":
                return GatewayResponse(200, {"status": "ok", "component": "agnes-gateway-adapter"})
            if method == "GET" and path == "/health/ready":
                return self._readiness(request_id)
            self._authorize(headers)
            if method == "POST" and path == "/internal/v1/llm/chat":
                payload = _decode_request_body(body)
                return self._chat(payload)
            if method == "POST" and path == "/internal/v1/deepseek/chat":
                payload = _decode_request_body(body)
                return self._deepseek_chat(payload, cancel_event=cancel_event)
            if method == "POST" and path == "/internal/v1/images/generations":
                payload = _decode_request_body(body)
                return self._image(payload)
            if method == "POST" and path == "/internal/v1/videos":
                payload = _decode_request_body(body)
                prepared = self._prepare_video_request(payload)
                return self._idempotent(path, headers, payload, lambda: self._video_submit(prepared))
            video_match = re.fullmatch(r"/internal/v1/videos/([^/]+)(/result)?", path)
            if method == "GET" and video_match:
                video_id = unquote(video_match.group(1))
                return self._video_poll(video_id, require_result=video_match.group(2) is not None)
            return self._error(404, "RESOURCE_NOT_FOUND", "Internal gateway route was not found", False, request_id)
        except _AuthenticationError:
            return self._error(
                401,
                "AUTHENTICATION_REQUIRED",
                "Worker gateway authentication is missing or invalid",
                False,
                request_id,
            )
        except ContractError as exc:
            message = str(exc)
            code = "IDEMPOTENCY_CONFLICT" if message.startswith("idempotency key") else "INVALID_REQUEST"
            status = 409 if code == "IDEMPOTENCY_CONFLICT" else 400
            if "unsupported" in message or "capability" in message:
                code, status = "UNSUPPORTED_CAPABILITY", 422
            return self._error(status, code, message, False, request_id)
        except TimeoutError:
            return self._error(504, "PROVIDER_TIMEOUT", "Provider operation timed out", True, request_id)
        except RequestCancelled:
            # Client disconnects receive no response. Keep direct callers inside the
            # shared, allowlisted gateway error contract without extending it here.
            return self._error(504, "PROVIDER_TIMEOUT", "Provider operation timed out", True, request_id)
        except OutputValidationFailure:
            return self._error(
                502,
                "OUTPUT_VALIDATION_FAILED",
                "Provider output failed validation",
                False,
                request_id,
            )
        except UpstreamFailure as exc:
            normalized = normalize_error(exc.payload, provider_status=exc.status)
            retry_after = None
            headers = None
            if normalized["code"] == "RATE_LIMITED":
                retry_after = exc.retry_after_seconds or 60
                headers = {"Retry-After": str(retry_after)}
            return self._error(
                _http_status_for_error(normalized["code"]),
                normalized["code"],
                normalized["message"],
                normalized["retryable"],
                request_id,
                retry_after_seconds=retry_after,
                headers=headers,
            )
        except RuntimeConfigError:
            return self._error(503, "DEPENDENCY_UNAVAILABLE", "Gateway runtime dependency is unavailable", True, request_id)
        except Exception:
            return self._error(500, "INTERNAL_ERROR", "Unexpected gateway failure", False, request_id)

    def _authorize(self, headers: Mapping[str, str]) -> None:
        authorization = _header(headers, "authorization")
        if not isinstance(authorization, str) or not authorization.startswith("Bearer "):
            raise _AuthenticationError()
        supplied = authorization[7:]
        expected = _read_secret(self.config.worker_token_file, "worker gateway token")
        if not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
            raise _AuthenticationError()

    def _idempotent(
        self,
        scope: str,
        headers: Mapping[str, str],
        payload: Mapping[str, Any],
        operation: Callable[[], GatewayResponse],
    ) -> GatewayResponse:
        key = _header(headers, "idempotency-key")
        if not isinstance(key, str) or not 8 <= len(key) <= 256:
            raise ContractError("Idempotency-Key must contain 8 to 256 characters")
        fingerprint = hashlib.sha256((scope + "\n" + _canonical_json(payload)).encode("utf-8")).hexdigest()
        # This runtime is intentionally a single process while SQLite owns the
        # local state. Cover lookup, upstream submit, and save so concurrent
        # retries cannot submit the same video twice.
        with self._idempotency_lock:
            replay = self.idempotency.reserve(scope, key, fingerprint)
            if replay is not None:
                return replay
            try:
                response = operation()
            except UpstreamFailure as exc:
                # A rate-limit response is a definitive rejection: no task was
                # created, so the same key may be retried after Retry-After.
                # Timeouts, network failures, and 5xx outcomes remain pending
                # because the Provider may already have accepted the submit.
                if exc.status == 429:
                    self.idempotency.release(scope, key, fingerprint)
                raise
            if 200 <= response.status < 300:
                self.idempotency.complete(scope, key, fingerprint, response)
            return response

    def _chat(self, payload: Mapping[str, Any]) -> GatewayResponse:
        model = _required_string(payload, "model")
        upstream_model(model, "llm")
        if payload.get("stream") is True:
            raise ContractError("streaming is an unsupported capability on the Worker gateway endpoint")
        messages = payload.get("messages")
        if type(messages) is not list:
            raise ContractError("messages must be an array")
        request_body = build_chat_request(messages, model=model, stream=False, extra_body=payload.get("extra_body"))
        response = self._request_new_api("POST", "/v1/chat/completions", request_body)
        choices = response.get("choices")
        if type(choices) is not list or not choices or type(choices[0]) is not dict:
            raise OutputValidationFailure("chat response is missing choices")
        message = choices[0].get("message")
        if type(message) is not dict or not isinstance(message.get("content"), str):
            raise OutputValidationFailure("chat response is missing assistant content")
        return GatewayResponse(
            200,
            {
                "model": model,
                "content": message["content"],
                "finish_reason": choices[0].get("finish_reason") if isinstance(choices[0].get("finish_reason"), str) else "stop",
            },
        )

    def _deepseek_chat(
        self, payload: Mapping[str, Any], *, cancel_event: Optional[threading.Event] = None
    ) -> GatewayResponse:
        # This endpoint deliberately has no caller-selected provider, model, or URL.
        allowed = {"messages", "max_output_tokens", "temperature", "top_p", "deadline_ms"}
        if set(payload) - allowed:
            raise ContractError("DeepSeek request contains unsupported fields")
        messages = payload.get("messages")
        if type(messages) is not list or not messages or len(messages) > 100:
            raise ContractError("messages must be a non-empty array")
        normalized_messages: list[dict[str, str]] = []
        for message in messages:
            if type(message) is not dict or set(message) != {"role", "content"}:
                raise ContractError("DeepSeek messages must contain only role and text content")
            role, content = message.get("role"), message.get("content")
            if role not in {"system", "user", "assistant"} or not isinstance(content, str) or not content.strip():
                raise ContractError("DeepSeek messages must be non-empty text")
            if len(content.encode("utf-8")) > 100_000:
                raise ContractError("DeepSeek message exceeds the size limit")
            normalized_messages.append({"role": role, "content": content})
        request_body: dict[str, Any] = {
            "model": DEEPSEEK_MODEL,
            "messages": normalized_messages,
            "stream": False,
            "response_format": {"type": "json_object"},
        }
        for name, minimum, maximum in (("max_output_tokens", 1, DEEPSEEK_MAX_OUTPUT_TOKENS), ("deadline_ms", 1, 120_000)):
            value = payload.get(name)
            if value is not None:
                if type(value) is not int or not minimum <= value <= maximum:
                    raise ContractError(f"{name} is outside the supported range")
                if name == "max_output_tokens":
                    request_body[name] = value
        for name in ("temperature", "top_p"):
            value = payload.get(name)
            if value is not None:
                if type(value) not in {int, float} or isinstance(value, bool) or not 0 <= value <= 2:
                    raise ContractError(f"{name} is outside the supported range")
                request_body[name] = value
        timeout = self.config.upstream_timeout_seconds
        if isinstance(payload.get("deadline_ms"), int):
            timeout = min(timeout, payload["deadline_ms"] / 1000)
        _raise_if_cancelled(cancel_event)
        response = self.transport.request(
            "POST", DEEPSEEK_BASE_URL + DEEPSEEK_CHANNEL["path"],
            token=_read_secret(self.config.deepseek_api_key_file, "DeepSeek API key"),
            body=request_body, timeout_seconds=timeout,
            cancel_event=cancel_event,
        )
        _raise_if_cancelled(cancel_event)
        choices = response.get("choices")
        if type(choices) is not list or not choices or type(choices[0]) is not dict:
            raise OutputValidationFailure("DeepSeek response is missing choices")
        message = choices[0].get("message")
        content = message.get("content") if type(message) is dict else None
        if not isinstance(content, str) or not content.strip() or len(content.encode("utf-8")) > MAX_UPSTREAM_BYTES:
            raise OutputValidationFailure("DeepSeek response is missing JSON content")
        try:
            decoded = json.loads(content)
        except json.JSONDecodeError as exc:
            raise OutputValidationFailure("DeepSeek response is not JSON") from exc
        if type(decoded) is not dict or not decoded:
            raise OutputValidationFailure("DeepSeek response JSON must be a non-empty object")
        result: dict[str, Any] = {"model": DEEPSEEK_MODEL, "json": decoded,
                                  "finish_reason": choices[0].get("finish_reason") if isinstance(choices[0].get("finish_reason"), str) else "stop"}
        usage = response.get("usage")
        if type(usage) is dict:
            projected = {}
            for source, target in (("prompt_tokens", "input_tokens"), ("completion_tokens", "output_tokens")):
                value = usage.get(source)
                if type(value) is int and value >= 0:
                    projected[target] = value
            if projected:
                result["usage"] = projected
        return GatewayResponse(200, result)

    def _image(self, payload: Mapping[str, Any]) -> GatewayResponse:
        model = _required_string(payload, "model")
        upstream_model(model, "image")
        prompt = _required_string(payload, "prompt")
        extra_body = payload.get("extra_body")
        if type(extra_body) is not dict or extra_body.get("response_format") != "url":
            raise ContractError("image response_format must be url inside extra_body")
        if "response_format" in payload:
            raise ContractError("image response_format must not be top-level")
        request_body = build_image_request(prompt, model=model, response_format="url", extra_body=extra_body)
        wire_body = dict(request_body)
        provider_options = wire_body.pop("extra_body")
        wire_body["response_format"] = provider_options["response_format"]
        response = self._request_new_api("POST", "/v1/images/generations", wire_body)
        images = response.get("data")
        if type(images) is not list or not images:
            raise OutputValidationFailure("image response is missing data")
        normalized: list[dict[str, str]] = []
        for item in images:
            if type(item) is not dict or not isinstance(item.get("url"), str):
                raise OutputValidationFailure("image response does not match url response mode")
            try:
                normalized.append({"url": validate_provider_url(item["url"])})
            except ContractError as exc:
                raise OutputValidationFailure("image response URL is unsafe") from exc
        return GatewayResponse(200, {"model": model, "response_format": "url", "images": normalized})

    def _prepare_video_request(self, payload: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
        if set(payload) - {"model", "prompt", "num_frames", "frame_rate", "image", "extra_body", "metadata"}:
            raise ContractError("video request contains unsupported fields")
        model = _required_string(payload, "model")
        provider_model = upstream_model(model, "video")
        prompt = _required_string(payload, "prompt")
        image = payload.get("image")
        extra_body = payload.get("extra_body", {})
        metadata = payload.get("metadata", {})
        if type(extra_body) is not dict or type(metadata) is not dict:
            raise ContractError("video request contains invalid object fields")
        if image is not None and extra_body.get("image") != image:
            raise ContractError("video image fields do not match")
        if set(extra_body) - {"image"} or set(metadata) - {"seconds", "size"}:
            raise ContractError("video request contains unsupported provider fields")
        request_body = build_video_request(
            prompt,
            model=provider_model,
            image=image,
            num_frames=payload.get("num_frames"),
            frame_rate=payload.get("frame_rate"),
        )
        return model, request_body

    def _video_submit(self, prepared: tuple[str, dict[str, Any]]) -> GatewayResponse:
        model, request_body = prepared
        response = self._request_agnes("POST", "/v1/videos", request_body)
        try:
            ids = parse_video_submission(response)
        except ContractError as exc:
            raise OutputValidationFailure("video submission response is invalid") from exc
        return GatewayResponse(202, {**ids, "status": "queued", "model": model})

    def _video_poll(self, video_id: str, *, require_result: bool) -> GatewayResponse:
        if not video_id.strip():
            raise ContractError("video_id must not be empty")
        response = self._request_agnes("GET", video_poll_path(video_id), None)
        try:
            normalized = normalize_video_status(response, expected_video_id=video_id)
        except ContractError as exc:
            raise OutputValidationFailure("video poll response is invalid") from exc
        if require_result and normalized["status"] != "completed":
            raise ContractError("video result is not output-ready")
        return GatewayResponse(200, normalized)

    def _request_new_api(
        self, method: str, path: str, body: Optional[Mapping[str, Any]]
    ) -> dict[str, Any]:
        return self.transport.request(
            method,
            self.config.new_api_base_url + path,
            token=_read_secret(self.config.new_api_token_file, "New API gateway token"),
            body=body,
            timeout_seconds=self.config.upstream_timeout_seconds,
        )

    def _request_agnes(
        self, method: str, path: str, body: Optional[Mapping[str, Any]] = None
    ) -> dict[str, Any]:
        return self.transport.request(
            method,
            self.config.agnes_video_base_url + path,
            token=_read_secret(self.config.agnes_video_key_file, "Agnes Video API key"),
            body=body,
            timeout_seconds=self.config.upstream_timeout_seconds,
        )

    def _readiness(self, request_id: str) -> GatewayResponse:
        try:
            self.config.validate()
            _read_secret(self.config.worker_token_file, "worker gateway token")
            _read_secret(self.config.new_api_token_file, "New API gateway token")
            _read_secret(self.config.agnes_video_key_file, "Agnes Video API key")
            _read_secret(self.config.deepseek_api_key_file, "DeepSeek API key")
            self.idempotency.check()
        except (RuntimeConfigError, OSError, sqlite3.Error):
            return self._error(503, "DEPENDENCY_UNAVAILABLE", "Gateway runtime is not ready", True, request_id)
        return GatewayResponse(200, {"status": "ready", "component": "agnes-gateway-adapter"})

    @staticmethod
    def _error(
        status: int,
        code: str,
        message: str,
        retryable: bool,
        request_id: str,
        *,
        retry_after_seconds: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> GatewayResponse:
        contract: dict[str, Any] = {
            "code": code,
            "message": message,
            "retryable": retryable,
            "request_id": request_id,
        }
        if retry_after_seconds is not None:
            contract["retry_after_seconds"] = retry_after_seconds
        body = sanitize_error_contract(
            contract,
            "Unexpected gateway failure",
        )
        return GatewayResponse(status, {"error": body}, headers)


class _AuthenticationError(ContractError):
    pass


class GatewayRequestHandler(BaseHTTPRequestHandler):
    server_version = "AutoCutGateway/1"

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch()

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch()

    def _dispatch(self) -> None:
        length_value = self.headers.get("Content-Length", "0")
        try:
            length = int(length_value)
        except ValueError:
            length = MAX_BODY_BYTES + 1
        if length < 0 or length > MAX_BODY_BYTES:
            response = self.server.application._error(  # type: ignore[attr-defined]
                413, "INVALID_REQUEST", "Request body exceeds the size limit", False, uuid4().hex
            )
        else:
            body = self.rfile.read(length) if length else b""
            cancellation = threading.Event()
            watcher_stop = threading.Event()
            watcher = threading.Thread(
                target=_watch_client_disconnect,
                args=(self.connection, cancellation, watcher_stop),
                daemon=True,
            )
            watcher.start()
            try:
                response = self.server.application.handle(  # type: ignore[attr-defined]
                    self.command, self.path, dict(self.headers.items()), body, cancellation
                )
            finally:
                watcher_stop.set()
                watcher.join(timeout=0.2)
        if "cancellation" in locals() and cancellation.is_set():
            return
        encoded = _canonical_json(response.body).encode("utf-8")
        self.send_response(response.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (response.headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(encoded)
        except (BrokenPipeError, ConnectionResetError):
            return

    def log_message(self, format: str, *args: Any) -> None:
        return


def _watch_client_disconnect(
    connection: socket.socket, cancellation: threading.Event, stop: threading.Event
) -> None:
    while not stop.wait(0.05):
        try:
            readable, _, _ = select.select([connection], [], [], 0.05)
            if readable and connection.recv(1, socket.MSG_PEEK) == b"":
                cancellation.set()
                return
        except (BlockingIOError, InterruptedError):
            continue
        except OSError:
            cancellation.set()
            return


def _raise_if_cancelled(cancel_event: Optional[threading.Event]) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise RequestCancelled()


def run(config: Optional[GatewayConfig] = None) -> None:
    runtime_config = config or GatewayConfig.from_environment()
    server = ThreadingHTTPServer((runtime_config.listen_host, runtime_config.listen_port), GatewayRequestHandler)
    server.application = GatewayApplication(runtime_config)  # type: ignore[attr-defined]
    server.serve_forever()


def _decode_request_body(body: bytes) -> dict[str, Any]:
    if not body:
        raise ContractError("JSON request body is required")
    try:
        value = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ContractError("request body is not valid JSON") from exc
    if type(value) is not dict:
        raise ContractError("request body must be an object")
    return value


def _decode_json_object(raw: bytes) -> dict[str, Any]:
    try:
        value = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise UpstreamFailure(502, {"message": "Provider returned invalid JSON"}) from exc
    if type(value) is not dict:
        raise UpstreamFailure(502, {"message": "Provider returned an invalid response shape"})
    return value


def _read_secret(path: Path, label: str) -> str:
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise RuntimeConfigError(f"{label} file is unavailable") from exc
    if not value:
        raise RuntimeConfigError(f"{label} file is empty")
    return value


def _required_string(source: Mapping[str, Any], field: str) -> str:
    value = source.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ContractError(f"{field} must be a non-empty string")
    return value.strip()


def _header(headers: Mapping[str, str], name: str) -> Optional[str]:
    for key, value in headers.items():
        if key.lower() == name:
            return value
    return None


def _request_id(headers: Mapping[str, str]) -> str:
    supplied = _header(headers, "x-request-id")
    return supplied if isinstance(supplied, str) and REQUEST_ID_PATTERN.fullmatch(supplied) else uuid4().hex


def _validate_base_url(value: str, name: str) -> None:
    try:
        parsed = urlsplit(value)
    except ValueError as exc:
        raise RuntimeConfigError(f"{name} is invalid") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise RuntimeConfigError(f"{name} must be a credential-free HTTP(S) URL")
    if parsed.query or parsed.fragment:
        raise RuntimeConfigError(f"{name} must not contain a query or fragment")


def _http_status_for_error(code: str) -> int:
    return {
        "RATE_LIMITED": 429,
        "PROVIDER_TIMEOUT": 504,
        "PROVIDER_UNAVAILABLE": 503,
        "PROVIDER_REJECTED": 502,
    }.get(code, 502)


def _parse_retry_after_seconds(value: Optional[str]) -> Optional[int]:
    if not isinstance(value, str) or not value or len(value) > 128:
        return None
    stripped = value.strip()
    if stripped.isdigit():
        return max(1, min(int(stripped), 86400))
    try:
        parsed = parsedate_to_datetime(stripped)
    except (TypeError, ValueError, OverflowError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    seconds = math.ceil((parsed - datetime.now(timezone.utc)).total_seconds())
    return max(1, min(seconds, 86400))


def _canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


if __name__ == "__main__":
    try:
        run()
    except RuntimeConfigError as exc:
        print(_canonical_json({"ok": False, "error": str(exc)}), file=sys.stderr)
        raise SystemExit(2)
