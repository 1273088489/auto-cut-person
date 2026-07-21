import json
import pathlib
import socket
import sys
import tempfile
import threading
import time
import unittest


ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))

from gateway_runtime import (  # noqa: E402
    GatewayApplication,
    GatewayConfig,
    RequestCancelled,
    RuntimeConfigError,
    UrllibTransport,
    UpstreamFailure,
    _watch_client_disconnect,
    _parse_retry_after_seconds,
)


def fixture(name):
    return json.loads((ROOT / "fixtures" / name).read_text(encoding="utf-8"))


class ReplayTransport:
    def __init__(self):
        self.calls = []
        self.video_polls = [
            fixture("video.poll.queued.json"),
            fixture("video.poll.in-progress.json"),
            fixture("video.poll.completed.json"),
        ]
        self.failure = None
        self.delay_seconds = 0
        self.image_response = fixture("image.response.json")
        self.cancel_after_request = False

    def request(self, method, url, *, token, body, timeout_seconds, cancel_event=None):
        self.calls.append(
            {
                "method": method,
                "url": url,
                "token": token,
                "body": body,
                "timeout": timeout_seconds,
            }
        )
        if self.delay_seconds:
            time.sleep(self.delay_seconds)
        if self.failure is not None:
            failure = self.failure
            self.failure = None
            raise failure
        if self.cancel_after_request and cancel_event is not None:
            cancel_event.set()
        if url == "https://api.deepseek.com/chat/completions":
            return fixture("deepseek.response.json")
        if url.endswith("/v1/chat/completions"):
            return fixture("chat.response.json")
        if url.endswith("/v1/images/generations"):
            return self.image_response
        if url.endswith("/v1/videos"):
            return fixture("video.submit.response.json")
        if "/agnesapi?video_id=" in url:
            return self.video_polls.pop(0)
        raise AssertionError("unexpected replay URL " + url)


class GatewayRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.temporary.name)
        self.worker_token = self._secret(root, "worker-token", "synthetic-worker-token")
        self.new_api_token = self._secret(root, "new-api-token", "synthetic-new-api-token")
        self.video_key = self._secret(root, "video-key", "synthetic-video-key")
        self.deepseek_key = self._secret(root, "deepseek-key", "synthetic-deepseek-key")
        self.transport = ReplayTransport()
        self.config = GatewayConfig(
            worker_token_file=self.worker_token,
            new_api_token_file=self.new_api_token,
            agnes_video_key_file=self.video_key,
            deepseek_api_key_file=self.deepseek_key,
            new_api_base_url="https://new-api.invalid",
            agnes_video_base_url="https://provider.invalid",
            state_db=root / "state" / "runtime.sqlite3",
            upstream_timeout_seconds=3,
        )
        self.application = GatewayApplication(self.config, self.transport)
        self.headers = {
            "Authorization": "Bearer synthetic-worker-token",
            "Idempotency-Key": "fixture-idempotency-key",
            "X-Request-ID": "request-fixture-001",
        }

    def tearDown(self):
        self.temporary.cleanup()

    @staticmethod
    def _secret(root, name, value):
        path = root / name
        path.write_text(value + "\n", encoding="utf-8")
        return path

    @staticmethod
    def _body(value):
        return json.dumps(value).encode("utf-8")

    def test_health_readiness_and_worker_authentication(self):
        live = self.application.handle("GET", "/health/live", {})
        ready = self.application.handle("GET", "/health/ready", {})
        denied = self.application.handle("POST", "/internal/v1/llm/chat", {}, b"{}")
        self.assertEqual(live.status, 200)
        self.assertEqual(ready.status, 200)
        self.assertEqual(denied.status, 401)
        self.assertEqual(denied.body["error"]["code"], "AUTHENTICATION_REQUIRED")

    def test_chat_and_image_replay_preserve_reviewed_contract(self):
        chat = self.application.handle(
            "POST",
            "/internal/v1/llm/chat",
            self.headers,
            self._body(fixture("chat.request.json")),
        )
        image_headers = {**self.headers, "Idempotency-Key": "fixture-image-key"}
        image = self.application.handle(
            "POST",
            "/internal/v1/images/generations",
            image_headers,
            self._body(fixture("image.request.json")),
        )
        self.assertEqual(chat.status, 200)
        self.assertEqual(chat.body["content"], "A concise promotional script.")
        self.assertEqual(image.status, 200)
        self.assertEqual(image.body["response_format"], "url")
        image_call = self.transport.calls[1]
        self.assertEqual(image_call["body"]["response_format"], "url")
        self.assertNotIn("extra_body", image_call["body"])
        image_request = fixture("image.request.json")
        self.assertEqual(image_request["extra_body"], {"response_format": "url"})
        self.assertNotIn("response_format", image_request)

    def test_video_submit_is_idempotent_and_maps_only_at_provider_boundary(self):
        request = fixture("video.request.json")
        first = self.application.handle(
            "POST", "/internal/v1/videos", self.headers, self._body(request)
        )
        replay = self.application.handle(
            "POST", "/internal/v1/videos", self.headers, self._body(request)
        )
        self.assertEqual(first.status, 202)
        self.assertEqual(first.body["model"], "agnes-video-v2.0")
        self.assertEqual(first.body["task_id"], "task-fixture-001")
        self.assertEqual(replay.body, first.body)
        self.assertEqual(replay.headers["Idempotent-Replay"], "true")
        self.assertEqual(len(self.transport.calls), 1)
        self.assertEqual(self.transport.calls[0]["body"]["model"], "Agnes-Video-V2.0")

        conflict_request = dict(request)
        conflict_request["prompt"] = "Different synthetic request"
        conflict = self.application.handle(
            "POST", "/internal/v1/videos", self.headers, self._body(conflict_request)
        )
        self.assertEqual(conflict.status, 409)
        self.assertEqual(conflict.body["error"]["code"], "IDEMPOTENCY_CONFLICT")

    def test_concurrent_video_retries_submit_once(self):
        self.transport.delay_seconds = 0.03
        request = self._body(fixture("video.request.json"))
        responses = []

        def submit():
            responses.append(
                self.application.handle("POST", "/internal/v1/videos", self.headers, request)
            )

        threads = [threading.Thread(target=submit) for _ in range(5)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(self.transport.calls), 1)
        self.assertEqual([response.status for response in responses], [202] * 5)
        self.assertEqual(sum(response.headers is not None for response in responses), 4)

    def test_uncertain_video_submit_is_reserved_before_provider_call(self):
        headers = {**self.headers, "Idempotency-Key": "fixture-uncertain-key"}
        request = self._body(fixture("video.request.json"))
        self.transport.failure = TimeoutError("synthetic uncertain submit")
        first = self.application.handle("POST", "/internal/v1/videos", headers, request)
        retry = self.application.handle("POST", "/internal/v1/videos", headers, request)
        self.assertEqual(first.status, 504)
        self.assertEqual(retry.status, 409)
        self.assertEqual(retry.body["error"]["code"], "IDEMPOTENCY_CONFLICT")
        self.assertEqual(len(self.transport.calls), 1)

    def test_rate_limited_video_submit_releases_reservation_for_same_key_retry(self):
        headers = {**self.headers, "Idempotency-Key": "fixture-rate-limit-video-key"}
        request = self._body(fixture("video.request.json"))
        self.transport.failure = UpstreamFailure(
            429,
            {"type": "rate_limit_error", "message": "Synthetic rate limit"},
            retry_after_seconds=7,
        )
        limited = self.application.handle("POST", "/internal/v1/videos", headers, request)
        succeeded = self.application.handle("POST", "/internal/v1/videos", headers, request)
        replay = self.application.handle("POST", "/internal/v1/videos", headers, request)
        self.assertEqual(limited.status, 429)
        self.assertEqual(limited.headers["Retry-After"], "7")
        self.assertEqual(succeeded.status, 202)
        self.assertEqual(replay.headers["Idempotent-Replay"], "true")
        self.assertEqual(len(self.transport.calls), 2)

    def test_video_poll_and_result_keep_completed_output_ready(self):
        queued = self.application.handle(
            "GET", "/internal/v1/videos/video-fixture-001", self.headers
        )
        in_progress = self.application.handle(
            "GET", "/internal/v1/videos/video-fixture-001", self.headers
        )
        completed = self.application.handle(
            "GET", "/internal/v1/videos/video-fixture-001/result", self.headers
        )
        self.assertEqual(queued.body["status"], "queued")
        self.assertEqual(in_progress.body["status"], "in_progress")
        self.assertEqual(completed.body["status"], "completed")
        self.assertNotEqual(completed.body["status"], "succeeded")
        self.assertEqual(
            completed.body["result_url"], "https://provider.invalid/fixtures/video-001.mp4"
        )

    def test_capability_error_timeout_and_provider_error_are_normalized(self):
        unsupported = self.application.handle(
            "POST",
            "/internal/v1/llm/chat",
            self.headers,
            self._body({"model": "agnes-video-v2", "messages": [{"role": "user", "content": "x"}]}),
        )
        self.assertEqual(unsupported.status, 422)
        self.assertEqual(unsupported.body["error"]["code"], "UNSUPPORTED_CAPABILITY")

        timeout_headers = {**self.headers, "Idempotency-Key": "fixture-timeout-key"}
        self.transport.failure = TimeoutError("synthetic timeout")
        timeout = self.application.handle(
            "POST",
            "/internal/v1/llm/chat",
            timeout_headers,
            self._body(fixture("chat.request.json")),
        )
        self.assertEqual(timeout.status, 504)
        self.assertEqual(timeout.body["error"]["code"], "PROVIDER_TIMEOUT")
        self.assertTrue(timeout.body["error"]["retryable"])

        canary = "".join(["SENSITIVE_", "CANARY"])
        error_headers = {**self.headers, "Idempotency-Key": "fixture-error-key"}
        self.transport.failure = UpstreamFailure(
            429,
            {
                "type": "rate_limit_error",
                "message": "token=" + canary,
                "raw": {"api_key": canary},
            },
        )
        error = self.application.handle(
            "POST",
            "/internal/v1/llm/chat",
            error_headers,
            self._body(fixture("chat.request.json")),
        )
        self.assertEqual(error.status, 429)
        self.assertEqual(error.body["error"]["code"], "RATE_LIMITED")
        self.assertEqual(error.body["error"]["retry_after_seconds"], 60)
        self.assertEqual(error.headers["Retry-After"], "60")
        self.assertNotIn(canary, json.dumps(error.body))

    def test_deepseek_json_channel_is_fixed_text_only_and_projects_usage(self):
        response = self.application.handle(
            "POST", "/internal/v1/deepseek/chat", self.headers,
            self._body({"messages": [{"role": "user", "content": "Make a storyboard."}], "max_output_tokens": 100}),
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(response.body["model"], "deepseek-v4-flash")
        self.assertEqual(response.body["json"], {"suggested_description": "Synthetic suggestion"})
        self.assertEqual(response.body["usage"], {"input_tokens": 12, "output_tokens": 8})
        call = self.transport.calls[-1]
        self.assertEqual(call["url"], "https://api.deepseek.com/chat/completions")
        self.assertEqual(call["body"]["model"], "deepseek-v4-flash")
        self.assertFalse(call["body"]["stream"])
        self.assertEqual(call["body"]["response_format"], {"type": "json_object"})
        rejected = self.application.handle(
            "POST", "/internal/v1/deepseek/chat", self.headers,
            self._body({"model": "other", "messages": [{"role": "user", "content": "x"}]}),
        )
        self.assertEqual(rejected.status, 422)

    def test_deepseek_empty_json_and_sensitive_error_are_not_exposed(self):
        self.transport.failure = UpstreamFailure(429, fixture("deepseek.error-rate-limit.json"))
        limited = self.application.handle("POST", "/internal/v1/deepseek/chat", self.headers, self._body({"messages": [{"role": "user", "content": "x"}]}))
        self.assertEqual(limited.status, 429)
        self.assertNotIn("SENSITIVE_CANARY", json.dumps(limited.body))
        original = self.transport.request
        self.transport.request = lambda *args, **kwargs: fixture("deepseek.empty-json.json")
        invalid = self.application.handle("POST", "/internal/v1/deepseek/chat", self.headers, self._body({"messages": [{"role": "user", "content": "x"}]}))
        self.assertEqual(invalid.status, 502)
        self.assertEqual(invalid.body["error"]["code"], "OUTPUT_VALIDATION_FAILED")
        self.transport.request = original

    def test_deepseek_5xx_and_timeout_are_normalized(self):
        self.transport.failure = UpstreamFailure(503, fixture("deepseek.error-5xx.json"))
        unavailable = self.application.handle("POST", "/internal/v1/deepseek/chat", self.headers, self._body({"messages": [{"role": "user", "content": "x"}]}))
        self.assertEqual(unavailable.status, 503)
        self.assertEqual(unavailable.body["error"]["code"], "PROVIDER_UNAVAILABLE")
        self.transport.failure = TimeoutError(fixture("deepseek.timeout.json")["error"]["message"])
        timed_out = self.application.handle("POST", "/internal/v1/deepseek/chat", self.headers, self._body({"messages": [{"role": "user", "content": "x"}], "deadline_ms": 10}))
        self.assertEqual(timed_out.status, 504)
        self.assertEqual(timed_out.body["error"]["code"], "PROVIDER_TIMEOUT")

    def test_deepseek_cancellation_prevents_upstream_request(self):
        cancellation = threading.Event()
        cancellation.set()
        response = self.application.handle(
            "POST", "/internal/v1/deepseek/chat", self.headers,
            self._body({"messages": [{"role": "user", "content": "x"}]}), cancellation,
        )
        self.assertEqual(response.status, 504)
        self.assertEqual(response.body["error"]["code"], "PROVIDER_TIMEOUT")
        self.assertEqual(self.transport.calls, [])

    def test_transport_cancellation_prevents_network_request(self):
        cancellation = threading.Event()
        cancellation.set()
        with self.assertRaises(RequestCancelled):
            UrllibTransport().request(
                "POST", "https://provider.invalid/chat/completions", token="synthetic-token",
                body={"model": "synthetic"}, timeout_seconds=1, cancel_event=cancellation,
            )

    def test_deepseek_discards_completed_upstream_result_after_cancellation(self):
        cancellation = threading.Event()
        self.transport.cancel_after_request = True
        response = self.application.handle(
            "POST", "/internal/v1/deepseek/chat", self.headers,
            self._body({"messages": [{"role": "user", "content": "x"}]}), cancellation,
        )
        self.assertEqual(response.status, 504)
        self.assertEqual(response.body["error"]["code"], "PROVIDER_TIMEOUT")
        self.assertEqual(len(self.transport.calls), 1)

    def test_client_disconnect_watcher_cancels_request(self):
        server_socket, client_socket = socket.socketpair()
        cancellation = threading.Event()
        stop = threading.Event()
        watcher = threading.Thread(
            target=_watch_client_disconnect,
            args=(server_socket, cancellation, stop),
            daemon=True,
        )
        watcher.start()
        client_socket.close()
        self.assertTrue(cancellation.wait(1))
        stop.set()
        watcher.join(timeout=1)
        server_socket.close()

    def test_retry_after_is_parsed_and_bounded(self):
        self.assertEqual(_parse_retry_after_seconds("120"), 120)
        self.assertEqual(_parse_retry_after_seconds("999999"), 86400)
        self.assertIsNone(_parse_retry_after_seconds("not-a-date"))

    def test_image_provider_url_must_be_public_credential_free_https(self):
        self.transport.image_response = {"data": [{"url": "https://127.0.0.1/private.png"}]}
        response = self.application.handle(
            "POST",
            "/internal/v1/images/generations",
            self.headers,
            self._body(fixture("image.request.json")),
        )
        self.assertEqual(response.status, 502)
        self.assertEqual(response.body["error"]["code"], "OUTPUT_VALIDATION_FAILED")
        self.assertNotIn("127.0.0.1", json.dumps(response.body))

    def test_empty_runtime_environment_fails_closed(self):
        with self.assertRaises(RuntimeConfigError):
            GatewayConfig.from_environment({})


if __name__ == "__main__":
    unittest.main()
