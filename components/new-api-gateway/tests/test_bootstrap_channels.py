import json
import pathlib
import sys
import tempfile
import unittest


ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))

from bootstrap_channels import (  # noqa: E402
    BootstrapError,
    load_manifest,
    plan_channels,
    reconcile_channels,
    resolve_desired_channels,
)


class FakeClient:
    def __init__(self, channels=None):
        self.channels = [dict(item) for item in (channels or [])]
        self.calls = []

    def list_channels(self):
        return [dict(item) for item in self.channels]

    def create_channel(self, channel):
        self.calls.append(("create", dict(channel)))
        created = dict(channel)
        created["id"] = max([item.get("id", 0) for item in self.channels] + [0]) + 1
        created.pop("key", None)
        self.channels.append(created)

    def update_channel(self, channel):
        self.calls.append(("update", dict(channel)))
        for current in self.channels:
            if current["id"] == channel["id"]:
                current.update({key: value for key, value in channel.items() if key != "key"})
                return
        raise AssertionError("unknown fake channel")


class BootstrapChannelTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_manifest(ROOT / "config" / "agnes-channels.json")
        self.desired = resolve_desired_channels(
            self.manifest, {"AGNES_LLM_IMAGE_BASE_URL": "https://provider.invalid"}
        )

    def test_release_and_alias_manifest_is_executable(self):
        release = self.manifest["release"]
        self.assertEqual(release["version"], "v0.8.4.2")
        self.assertIn("@sha256:", release["image"])
        self.assertEqual(release["health_path"], "/api/status")
        image = next(item for item in self.manifest["channels"] if item["id"] == "agnes-image")
        self.assertEqual(image["request"]["extra_body"], {"response_format": "url"})
        self.assertNotIn("response_format", image["request"])

    def test_create_then_repeat_is_noop(self):
        client = FakeClient()
        with tempfile.TemporaryDirectory() as directory:
            key_file = pathlib.Path(directory) / "provider-key"
            key_file.write_text("synthetic-local-channel-key\n", encoding="utf-8")
            first = reconcile_channels(
                client, self.desired, apply=True, provider_key_file=key_file
            )
            second = reconcile_channels(
                client, self.desired, apply=True, provider_key_file=key_file
            )
        self.assertEqual([item.action for item in first], ["create", "create"])
        self.assertEqual([item.action for item in second], ["noop", "noop"])
        self.assertEqual([call[0] for call in client.calls], ["create", "create"])
        serialized = json.dumps([item.as_dict() for item in first])
        self.assertNotIn("synthetic-local-channel-key", serialized)

    def test_diff_and_reconcile_update_only_managed_fields(self):
        existing = []
        for index, desired in enumerate(self.desired, start=10):
            current = dict(desired)
            current["id"] = index
            existing.append(current)
        existing[0]["models"] = "drifted-model"
        existing[0]["base_url"] = "https://old.invalid"
        client = FakeClient(existing)
        plan = reconcile_channels(client, self.desired, apply=False)
        self.assertEqual(plan[0].action, "update")
        self.assertEqual(plan[0].changes, ("base_url", "models"))
        self.assertEqual(plan[1].action, "noop")
        reconcile_channels(client, self.desired, apply=True)
        self.assertEqual(client.calls[0][0], "update")
        self.assertNotIn("key", client.calls[0][1])
        self.assertEqual(
            [item.action for item in plan_channels(self.desired, client.list_channels())],
            ["noop", "noop"],
        )

    def test_rotation_is_explicit_and_never_part_of_diff(self):
        existing = []
        for index, desired in enumerate(self.desired, start=1):
            current = dict(desired)
            current["id"] = index
            existing.append(current)
        client = FakeClient(existing)
        with tempfile.TemporaryDirectory() as directory:
            key_file = pathlib.Path(directory) / "provider-key"
            key_file.write_text("synthetic-rotated-key\n", encoding="utf-8")
            reconcile_channels(
                client,
                self.desired,
                apply=True,
                provider_key_file=key_file,
                rotate_key=True,
            )
        self.assertEqual(len(client.calls), 2)
        self.assertTrue(all(call[1]["key"] == "synthetic-rotated-key" for call in client.calls))

    def test_ambiguous_managed_identity_fails_closed(self):
        desired = self.desired[0]
        with self.assertRaises(BootstrapError):
            plan_channels(
                [desired],
                [
                    {"id": 1, "name": desired["name"], "tag": "other"},
                    {"id": 2, "name": "other", "tag": desired["tag"]},
                ],
            )

    def test_empty_environment_config_is_rejected_without_secret_output(self):
        with self.assertRaises(BootstrapError) as caught:
            resolve_desired_channels(self.manifest, {})
        self.assertIn("AGNES_LLM_IMAGE_BASE_URL", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
