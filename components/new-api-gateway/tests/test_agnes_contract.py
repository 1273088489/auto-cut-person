import json
import pathlib
import sys
import unittest


ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))

from agnes_contract import (  # noqa: E402
    ContractError,
    build_chat_request,
    build_image_request,
    build_video_request,
    normalize_error,
    normalize_video_status,
    parse_video_submission,
    validate_provider_url,
    video_poll_path,
)


def fixture(name):
    with (ROOT / "fixtures" / name).open(encoding="utf-8") as handle:
        return json.load(handle)


class AgnesContractTests(unittest.TestCase):
    def test_chat_request_and_response_fixture(self):
        request = fixture("chat.request.json")
        self.assertEqual(build_chat_request(request["messages"], model=request["model"]), request)
        self.assertIn("choices", fixture("chat.response.json"))

    def test_image_response_format_stays_in_extra_body(self):
        request = fixture("image.request.json")
        actual = build_image_request(request["prompt"], model=request["model"], **request["extra_body"])
        self.assertEqual(actual["extra_body"]["response_format"], "url")
        self.assertNotIn("response_format", actual)
        self.assertIn("data", fixture("image.response.json"))

    def test_video_submission_and_polling_mapping(self):
        ids = parse_video_submission(fixture("video.submit.response.json"))
        self.assertEqual(ids, {"task_id": "task-fixture-001", "video_id": "video-fixture-001"})
        self.assertEqual(video_poll_path(ids["video_id"]), "/agnesapi?video_id=video-fixture-001")
        self.assertEqual(normalize_video_status(fixture("video.poll.queued.json"))["status"], "queued")
        self.assertEqual(normalize_video_status(fixture("video.poll.in-progress.json"))["status"], "running")
        completed = normalize_video_status(fixture("video.poll.completed.json"))
        self.assertEqual(completed, {"status": "succeeded", "result_url": "https://provider.invalid/fixtures/video-001.mp4"})
        failed = normalize_video_status(fixture("video.poll.failed.json"))
        self.assertEqual(failed["status"], "failed")
        self.assertFalse(failed["error"]["retryable"])

    def test_nested_poll_response_and_status_aliases(self):
        completed = normalize_video_status(
            {
                "data": {
                    "video_id": "video-fixture-001",
                    "status": "PROCESSING",
                }
            }
        )
        self.assertEqual(completed, {"status": "running"})
        completed = normalize_video_status(
            {
                "data": {
                    "video_id": "video-fixture-001",
                    "status": "completed",
                    "video_url": "https://provider.invalid/fixtures/video-001.mp4",
                }
            }
        )
        self.assertEqual(completed["status"], "succeeded")
        self.assertEqual(completed["result_url"], "https://provider.invalid/fixtures/video-001.mp4")

    def test_video_ids_and_poll_path_are_trimmed_and_escaped(self):
        ids = parse_video_submission(
            {"data": {"task_id": " task-fixture-001 ", "video_id": "video/fixture-001"}}
        )
        self.assertEqual(ids, {"task_id": "task-fixture-001", "video_id": "video/fixture-001"})
        self.assertEqual(video_poll_path(ids["video_id"]), "/agnesapi?video_id=video%2Ffixture-001")
        with self.assertRaises(ContractError):
            video_poll_path(123)  # type: ignore[arg-type]

    def test_errors_are_normalized_and_redacted(self):
        payload = fixture("error.rate-limit.json")["error"]
        result = normalize_error(payload, provider_status=429)
        self.assertEqual(result["code"], "rate_limit_error")
        self.assertTrue(result["retryable"])
        self.assertNotIn("api_key", result)
        self.assertNotIn("raw", result)

    def test_invalid_shapes_fail_closed(self):
        with self.assertRaises(ContractError):
            parse_video_submission({"task_id": "only-one-id"})
        with self.assertRaises(ContractError):
            normalize_video_status({"status": "completed"})
        with self.assertRaises(ContractError):
            build_video_request(" ")

    def test_provider_urls_reject_ssrf_targets(self):
        for value in (
            "http://provider.example/video.mp4",
            "https://127.0.0.1/video.mp4",
            "https://10.0.0.4/video.mp4",
            "https://user:password@provider.example/video.mp4",
            "https://localhost/video.mp4",
        ):
            with self.subTest(value=value):
                with self.assertRaises(ContractError):
                    validate_provider_url(value)
        self.assertEqual(
            validate_provider_url("https://provider.invalid/fixtures/video-001.mp4"),
            "https://provider.invalid/fixtures/video-001.mp4",
        )


if __name__ == "__main__":
    unittest.main()
