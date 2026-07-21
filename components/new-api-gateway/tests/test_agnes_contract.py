import json
import pathlib
import sys
import unittest
from collections.abc import Mapping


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
    upstream_model,
    validate_provider_url,
    video_poll_path,
)
from sanitizer import SANITIZER_POLICY, sanitize  # noqa: E402


SECURITY_FIXTURES = ROOT.parent / "contracts" / "security" / "v1" / "canary-fixtures.json"


def fixture(name):
    with (ROOT / "fixtures" / name).open(encoding="utf-8") as handle:
        return json.load(handle)


def materialize(value, fixtures, canary):
    if isinstance(value, str):
        result = value.replace(fixtures["placeholder"], canary)
        for placeholder, fragments in fixtures.get("synthetic_value_fragments", {}).items():
            result = result.replace(placeholder, "".join(fragments).replace(fixtures["placeholder"], canary))
        return result
    if isinstance(value, list):
        return [materialize(item, fixtures, canary) for item in value]
    if isinstance(value, dict):
        return {key: materialize(item, fixtures, canary) for key, item in value.items()}
    return value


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

    def test_model_aliases_have_one_reviewed_upstream_mapping(self):
        self.assertEqual(upstream_model("agnes-2.0-flash", "llm"), "Agnes-2.0-Flash")
        self.assertEqual(
            upstream_model("agnes-image-2.0-flash", "image"), "Agnes-Image-2.0-Flash"
        )
        self.assertEqual(upstream_model("agnes-video-v2.0", "video"), "Agnes-Video-V2.0")
        with self.assertRaises(ContractError):
            upstream_model("agnes-video-v2", "video")
        with self.assertRaises(ContractError):
            upstream_model("agnes-video-v2.0", "image")

    def test_video_submission_and_polling_mapping(self):
        ids = parse_video_submission(fixture("video.submit.response.json"))
        self.assertEqual(ids, {"task_id": "task-fixture-001", "video_id": "video-fixture-001"})
        self.assertEqual(video_poll_path(ids["video_id"]), "/agnesapi?video_id=video-fixture-001")
        self.assertEqual(normalize_video_status(fixture("video.poll.queued.json"))["status"], "queued")
        self.assertEqual(
            normalize_video_status(fixture("video.poll.in-progress.json"))["status"], "in_progress"
        )
        completed = normalize_video_status(
            fixture("video.poll.completed.json"), expected_video_id=ids["video_id"]
        )
        self.assertEqual(
            completed,
            {
                "video_id": "video-fixture-001",
                "status": "completed",
                "result_url": "https://provider.invalid/fixtures/video-001.mp4",
            },
        )

    def test_completed_video_uses_metadata_url_and_projects_actual_size_seconds(self):
        completed = normalize_video_status({
            "video_id": "fixture-video", "status": "completed",
            "metadata": {"url": "https://provider.invalid/video.mp4", "size": {"width": 1080, "height": 1920}, "seconds": 5}
        })
        self.assertEqual(completed["result_url"], "https://provider.invalid/video.mp4")
        self.assertEqual(completed["metadata"], {"width": 1080, "height": 1920, "duration_seconds": 5})
        failed = normalize_video_status(fixture("video.poll.failed.json"))
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["error"]["code"], "PROVIDER_TIMEOUT")
        self.assertTrue(failed["error"]["retryable"])

    def test_nested_poll_response_and_status_aliases(self):
        completed = normalize_video_status(
            {
                "data": {
                    "video_id": "video-fixture-001",
                    "status": "PROCESSING",
                }
            }
        )
        self.assertEqual(completed, {"video_id": "video-fixture-001", "status": "in_progress"})
        completed = normalize_video_status(
            {
                "data": {
                    "video_id": "video-fixture-001",
                    "status": "completed",
                    "video_url": "https://provider.invalid/fixtures/video-001.mp4",
                }
            }
        )
        self.assertEqual(completed["status"], "completed")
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
        self.assertEqual(result["code"], "RATE_LIMITED")
        self.assertTrue(result["retryable"])
        self.assertNotIn("provider_status", result)
        self.assertNotIn("api_key", result)
        self.assertNotIn("raw", result)
        rejected = normalize_error({"message": "upstream credentials rejected"}, provider_status=401)
        self.assertEqual(rejected["code"], "PROVIDER_REJECTED")
        self.assertEqual(rejected["message"], "Provider request was rejected")
        self.assertFalse(rejected["retryable"])
        unavailable = normalize_error(
            {"message": "upstream credentials unavailable", "retryable": True},
            provider_status=403,
        )
        self.assertEqual(unavailable["code"], "PROVIDER_UNAVAILABLE")
        self.assertEqual(unavailable["message"], "Provider request was rejected")
        self.assertTrue(unavailable["retryable"])
        self.assertNotIn("provider_status", unavailable)

    def test_shared_security_fixtures_match_python_sanitizer(self):
        cases = json.loads(SECURITY_FIXTURES.read_text(encoding="utf-8"))
        canary = "".join(cases["canary_fragments"])
        for case in cases["cases"]:
            with self.subTest(case=case["name"]):
                actual = sanitize(materialize(case["input"], cases, canary))
                self.assertEqual(actual, case["expected"])
                self.assertNotIn(canary, json.dumps(actual))

    def test_audit_canary_reproduction_is_a_negative_regression(self):
        canary = "".join(["SENSITIVE_", "CANARY"])
        result = normalize_error(
            {
                "message": "token=" + canary,
                "headers": {"Authorization": "Bearer " + canary},
                "raw": {"password": canary},
            }
        )
        self.assertEqual(set(result), {"code", "message", "retryable"})
        self.assertEqual(result["code"], "PROVIDER_REJECTED")
        self.assertNotIn(canary, json.dumps(result))
        standalone = normalize_error({"message": canary})
        self.assertNotIn(canary, json.dumps(standalone))

    def test_sanitizer_bounds_cycles_and_conversion_hooks(self):
        cycle = {}
        cycle["self"] = cycle
        self.assertEqual(sanitize(cycle)["self"], SANITIZER_POLICY["markers"]["cycle"])
        deep = {}
        cursor = deep
        for _ in range(SANITIZER_POLICY["limits"]["max_depth"] + 2):
            cursor["next"] = {}
            cursor = cursor["next"]
        self.assertIn(SANITIZER_POLICY["markers"]["depth"], json.dumps(sanitize(deep)))

        class ConversionTrap:
            called = False

            def __str__(self):
                self.called = True
                raise AssertionError("custom conversion must not run")

        trap = ConversionTrap()
        self.assertEqual(sanitize(trap), SANITIZER_POLICY["markers"]["non_plain"])
        self.assertFalse(trap.called)
        self.assertEqual(
            sanitize("https://provider.invalid:bad/path?token=value"),
            "[REDACTED-URL]",
        )

    def test_invalid_shapes_fail_closed(self):
        with self.assertRaises(ContractError):
            parse_video_submission({"task_id": "only-one-id"})
        with self.assertRaises(ContractError):
            normalize_video_status({"status": "completed"})
        with self.assertRaises(ContractError):
            build_video_request(" ")
        with self.assertRaises(ContractError):
            normalize_video_status(
                fixture("video.poll.queued.json"), expected_video_id="another-video"
            )

    def test_hostile_mappings_and_status_conversion_hooks_fail_closed(self):
        class HostileMapping(Mapping):
            called = False

            def __getitem__(self, key):
                self.called = True
                raise AssertionError("mapping access must not run")

            def __iter__(self):
                self.called = True
                raise AssertionError("mapping iteration must not run")

            def __len__(self):
                self.called = True
                raise AssertionError("mapping length must not run")

            def get(self, key, default=None):
                self.called = True
                raise AssertionError("mapping get must not run")

        class HostileDict(dict):
            called = False

            def get(self, key, default=None):
                self.called = True
                raise AssertionError("dict subclass get must not run")

        for hostile in (HostileMapping(), HostileDict()):
            with self.subTest(hostile=type(hostile).__name__):
                with self.assertRaises(ContractError):
                    normalize_video_status(hostile)
                with self.assertRaises(ContractError):
                    parse_video_submission(hostile)
                normalized = normalize_error(hostile)
                self.assertEqual(normalized["code"], "PROVIDER_REJECTED")
                self.assertFalse(hostile.called)

        nested = HostileMapping()
        with self.assertRaises(ContractError):
            normalize_video_status({"data": nested})
        self.assertFalse(nested.called)

        failed_error = HostileMapping()
        failed = normalize_video_status(
            {"video_id": "video-fixture-001", "status": "failed", "error": failed_error}
        )
        self.assertEqual(failed["error"]["code"], "PROVIDER_REJECTED")
        self.assertFalse(failed_error.called)

        class ConversionTrap:
            called = False

            def __str__(self):
                self.called = True
                raise AssertionError("status conversion must not run")

        status = ConversionTrap()
        with self.assertRaises(ContractError):
            normalize_video_status({"status": status})
        self.assertFalse(status.called)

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
