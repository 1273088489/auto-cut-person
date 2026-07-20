import os
import pathlib
import stat
import sys
import tempfile
import unittest


ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))

from secret_entrypoint import (  # noqa: E402
    COPY_VARIABLE,
    MAX_SECRET_BYTES,
    SecretEntrypointError,
    normalized_command,
    prepare_secret_files,
)


class SecretEntrypointTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temporary.name)
        self.target = self.root / "target"
        self.target.mkdir(mode=0o700)

    def tearDown(self):
        self.temporary.cleanup()

    def _secret(self, name, value=b"synthetic-secret\n"):
        path = self.root / name
        path.write_bytes(value)
        path.chmod(0o600)
        return path

    def test_copies_only_declared_allowlisted_files_and_rewrites_paths(self):
        worker = self._secret("worker")
        upstream = self._secret("upstream")
        environment = {
            COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE,NEW_API_GATEWAY_TOKEN_FILE",
            "WORKER_GATEWAY_TOKEN_FILE": str(worker),
            "NEW_API_GATEWAY_TOKEN_FILE": str(upstream),
        }

        prepare_secret_files(
            environment,
            self.target,
            target_uid=os.getuid(),
            target_gid=os.getgid(),
        )

        for name in ("WORKER_GATEWAY_TOKEN_FILE", "NEW_API_GATEWAY_TOKEN_FILE"):
            copied = pathlib.Path(environment[name])
            self.assertEqual(copied.parent, self.target)
            self.assertEqual(copied.read_bytes(), b"synthetic-secret\n")
            self.assertEqual(stat.S_IMODE(copied.stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o700)

    def test_rejects_unknown_duplicate_missing_and_relative_configuration(self):
        cases = (
            {COPY_VARIABLE: "UNREVIEWED_SECRET_FILE"},
            {COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE,WORKER_GATEWAY_TOKEN_FILE"},
            {COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE"},
            {
                COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE",
                "WORKER_GATEWAY_TOKEN_FILE": "relative-secret",
            },
        )
        for environment in cases:
            with self.subTest(environment=environment):
                with self.assertRaises(SecretEntrypointError):
                    prepare_secret_files(environment, self.target, os.getuid(), os.getgid())

    def test_rejects_symlink_empty_oversized_and_insecure_target(self):
        source = self._secret("source")
        symlink = self.root / "symlink"
        symlink.symlink_to(source)
        empty = self._secret("empty", b" \n")
        oversized = self._secret("oversized", b"x" * (MAX_SECRET_BYTES + 1))
        for candidate in (symlink, empty, oversized):
            with self.subTest(candidate=candidate.name):
                environment = {
                    COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE",
                    "WORKER_GATEWAY_TOKEN_FILE": str(candidate),
                }
                with self.assertRaises(SecretEntrypointError):
                    prepare_secret_files(environment, self.target, os.getuid(), os.getgid())

        self.target.chmod(0o755)
        environment = {
            COPY_VARIABLE: "WORKER_GATEWAY_TOKEN_FILE",
            "WORKER_GATEWAY_TOKEN_FILE": str(source),
        }
        with self.assertRaises(SecretEntrypointError):
            prepare_secret_files(environment, self.target, os.getuid(), os.getgid())

    def test_normalizes_legacy_python_entrypoint_arguments(self):
        self.assertEqual(
            normalized_command(["-m", "gateway_runtime"]),
            [sys.executable, "-m", "gateway_runtime"],
        )
        self.assertEqual(normalized_command(["python3", "probe.py"]), ["python3", "probe.py"])
        with self.assertRaises(SecretEntrypointError):
            normalized_command([])


if __name__ == "__main__":
    unittest.main()
