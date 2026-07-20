"""Copy explicitly allowed Compose secrets, then permanently drop privileges."""

from __future__ import annotations

import os
from pathlib import Path
import stat
import sys
from typing import Mapping, MutableMapping, Sequence


TARGET_UID = 65532
TARGET_GID = 65532
TARGET_DIRECTORY = Path("/run/auto-cut-secrets")
MAX_SECRET_BYTES = 64 * 1024
COPY_VARIABLE = "AUTOCUT_COPY_SECRET_FILE_VARS"
ALLOWED_SECRET_FILE_VARIABLES = frozenset(
    {
        "AGNES_VIDEO_API_KEY_FILE",
        "DEEPSEEK_API_KEY_FILE",
        "NEW_API_GATEWAY_TOKEN_FILE",
        "WORKER_GATEWAY_TOKEN_FILE",
    }
)


class SecretEntrypointError(RuntimeError):
    pass


def _requested_variables(environment: Mapping[str, str]) -> tuple[str, ...]:
    raw = environment.get(COPY_VARIABLE, "")
    names = tuple(item.strip() for item in raw.split(",") if item.strip())
    if len(set(names)) != len(names):
        raise SecretEntrypointError(f"{COPY_VARIABLE} contains duplicate entries")
    unknown = sorted(set(names) - ALLOWED_SECRET_FILE_VARIABLES)
    if unknown:
        raise SecretEntrypointError(
            f"{COPY_VARIABLE} contains unsupported variables: {', '.join(unknown)}"
        )
    return names


def _read_secret(path: Path) -> bytes:
    if not path.is_absolute():
        raise SecretEntrypointError("secret source paths must be absolute")
    flags = os.O_RDONLY | os.O_CLOEXEC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        descriptor = os.open(path, flags)
    except OSError as exc:
        raise SecretEntrypointError("a configured secret source is unavailable") from exc
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            raise SecretEntrypointError("a configured secret source is not a regular file")
        value = os.read(descriptor, MAX_SECRET_BYTES + 1)
        if len(value) > MAX_SECRET_BYTES:
            raise SecretEntrypointError("a configured secret exceeds the size limit")
        if not value.strip():
            raise SecretEntrypointError("a configured secret is empty")
        return value
    finally:
        os.close(descriptor)


def _write_secret(path: Path, value: bytes, target_uid: int, target_gid: int) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        descriptor = os.open(path, flags, 0o400)
    except OSError as exc:
        raise SecretEntrypointError("the private secret copy cannot be created") from exc
    try:
        offset = 0
        while offset < len(value):
            offset += os.write(descriptor, value[offset:])
        os.fchmod(descriptor, 0o400)
        metadata = os.fstat(descriptor)
        if (metadata.st_uid, metadata.st_gid) != (target_uid, target_gid):
            os.fchown(descriptor, target_uid, target_gid)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def prepare_secret_files(
    environment: MutableMapping[str, str],
    target_directory: Path = TARGET_DIRECTORY,
    target_uid: int = TARGET_UID,
    target_gid: int = TARGET_GID,
) -> None:
    names = _requested_variables(environment)
    if not names:
        return
    try:
        directory_metadata = target_directory.lstat()
    except OSError as exc:
        raise SecretEntrypointError("the private secret tmpfs is unavailable") from exc
    if not stat.S_ISDIR(directory_metadata.st_mode):
        raise SecretEntrypointError("the private secret target is not a directory")
    if stat.S_IMODE(directory_metadata.st_mode) != 0o700:
        raise SecretEntrypointError("the private secret tmpfs must have mode 0700")

    for name in names:
        source = environment.get(name, "").strip()
        if not source:
            raise SecretEntrypointError(f"{name} is required")
        destination = target_directory / name.lower()
        _write_secret(destination, _read_secret(Path(source)), target_uid, target_gid)
        environment[name] = str(destination)

    if (directory_metadata.st_uid, directory_metadata.st_gid) != (target_uid, target_gid):
        os.chown(target_directory, target_uid, target_gid)


def normalized_command(arguments: Sequence[str]) -> list[str]:
    if not arguments:
        raise SecretEntrypointError("a gateway command is required")
    if arguments[0].startswith("-"):
        return [sys.executable, *arguments]
    return list(arguments)


def drop_privileges_and_exec(command: Sequence[str], environment: Mapping[str, str]) -> None:
    if os.geteuid() == 0:
        os.setgroups([])
        os.setgid(TARGET_GID)
        os.setuid(TARGET_UID)
    if (os.geteuid(), os.getegid()) != (TARGET_UID, TARGET_GID) or os.getgroups():
        raise SecretEntrypointError("gateway privilege drop did not complete")
    os.execvpe(command[0], list(command), dict(environment))


def main(arguments: Sequence[str] = sys.argv[1:]) -> int:
    environment = dict(os.environ)
    try:
        prepare_secret_files(environment)
        command = normalized_command(arguments)
        drop_privileges_and_exec(command, environment)
    except SecretEntrypointError as exc:
        print(f"gateway startup failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
