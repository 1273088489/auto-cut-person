"""Deterministic local provider used only for replay proof.

It binds inside the Compose internal network, reads synthetic tokens from local
secret files, and never makes an outbound request.
"""

from __future__ import annotations

import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
from typing import Any
from urllib.parse import parse_qs, urlsplit


COMPONENT_ROOT = Path(__file__).resolve().parents[1]
FIXTURES = COMPONENT_ROOT / "fixtures"
MAX_BODY_BYTES = 1024 * 1024


class MockState:
    def __init__(self):
        self._lock = threading.Lock()
        self.polls: dict[str, int] = {}

    def next_poll(self, video_id: str) -> dict[str, Any]:
        with self._lock:
            index = self.polls.get(video_id, 0)
            self.polls[video_id] = index + 1
        names = (
            "video.poll.queued.json",
            "video.poll.in-progress.json",
            "video.poll.completed.json",
        )
        return fixture(names[min(index, len(names) - 1)])


class MockProviderHandler(BaseHTTPRequestHandler):
    server_version = "AutoCutMockProvider/1"

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlsplit(self.path)
        if parsed.path == "/health/live":
            self._json(200, {"status": "ok"})
            return
        if parsed.path == "/agnesapi":
            if not self._authorized(self.server.video_tokens):  # type: ignore[attr-defined]
                return
            video_id = parse_qs(parsed.query).get("video_id", [""])[0]
            if video_id != "video-fixture-001":
                self._json(404, {"error": {"code": "not_found", "message": "Synthetic task not found"}})
                return
            self._json(200, self.server.state.next_poll(video_id))  # type: ignore[attr-defined]
            return
        self._json(404, {"error": {"code": "not_found", "message": "Synthetic route not found"}})

    def do_POST(self) -> None:  # noqa: N802
        if self.path in {"/v1/chat/completions", "/v1/images/generations"}:
            if not self._authorized(self.server.channel_tokens):  # type: ignore[attr-defined]
                return
        elif self.path == "/v1/videos":
            if not self._authorized(self.server.video_tokens):  # type: ignore[attr-defined]
                return
        else:
            self._json(404, {"error": {"code": "not_found", "message": "Synthetic route not found"}})
            return
        body = self._body()
        if body is None:
            return
        prompt = body.get("prompt")
        if prompt == "fixture:error:rate-limit":
            self._json(429, fixture("error.rate-limit.json"))
            return
        if self.path == "/v1/chat/completions":
            self._json(200, fixture("chat.response.json"))
        elif self.path == "/v1/images/generations":
            if body.get("response_format") != "url":
                self._json(400, {"error": {"code": "invalid_request", "message": "Synthetic response mode mismatch"}})
                return
            self._json(200, fixture("image.response.json"))
        else:
            self._json(202, fixture("video.submit.response.json"))

    def _body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = MAX_BODY_BYTES + 1
        if length <= 0 or length > MAX_BODY_BYTES:
            self._json(400, {"error": {"code": "invalid_request", "message": "Synthetic body rejected"}})
            return None
        try:
            value = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._json(400, {"error": {"code": "invalid_request", "message": "Synthetic JSON rejected"}})
            return None
        if type(value) is not dict:
            self._json(400, {"error": {"code": "invalid_request", "message": "Synthetic object required"}})
            return None
        return value

    def _authorized(self, expected_tokens: tuple[str, ...]) -> bool:
        supplied = self.headers.get("Authorization", "")
        candidate = supplied[7:] if supplied.startswith("Bearer ") else ""
        valid = any(
            hmac.compare_digest(candidate.encode("utf-8"), expected.encode("utf-8"))
            for expected in expected_tokens
        )
        if not valid:
            self._json(401, {"error": {"code": "unauthorized", "message": "Synthetic authorization rejected"}})
        return valid

    def _json(self, status: int, value: Any) -> None:
        encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, format: str, *args: Any) -> None:
        return


def fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def _secret(path: str) -> str:
    value = Path(path).read_text(encoding="utf-8").strip()
    if not value:
        raise RuntimeError("mock secret file is empty")
    return value


def run() -> None:
    host = os.environ.get("MOCK_PROVIDER_HOST", "0.0.0.0")
    port = int(os.environ.get("MOCK_PROVIDER_PORT", "8080"))
    server = ThreadingHTTPServer((host, port), MockProviderHandler)
    server.channel_tokens = tuple(  # type: ignore[attr-defined]
        _secret(path) for path in os.environ["MOCK_CHANNEL_TOKEN_FILES"].split(",")
    )
    server.video_tokens = (_secret(os.environ["MOCK_VIDEO_TOKEN_FILE"]),)  # type: ignore[attr-defined]
    server.state = MockState()  # type: ignore[attr-defined]
    server.serve_forever()


if __name__ == "__main__":
    run()
