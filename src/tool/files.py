"""Files live in the sandbox's /files volume. These read and write them through docker."""

import os
import subprocess


def read_file(path: str) -> bytes:
    """The contents of a file in the sandbox. A relative path is relative to /files."""
    return subprocess.run(
        ["docker", "exec", os.environ["SANDBOX_CONTAINER"], "cat", path],
        capture_output=True,
        check=True,
    ).stdout


def write_file(path: str, data: bytes) -> None:
    """Write a file in the sandbox, creating its folder. A relative path is relative to /files."""
    subprocess.run(
        ["docker", "exec", "-i", os.environ["SANDBOX_CONTAINER"], "sh", "-c", 'mkdir -p "$(dirname "$0")" && cat > "$0"', path],
        input=data,
        check=True,
    )


def missing_files(paths: list[str]) -> list[str]:
    """Which of these paths are not files in the sandbox, in one docker call."""
    if not paths:
        return []
    result = subprocess.run(
        ["docker", "exec", os.environ["SANDBOX_CONTAINER"], "sh", "-c", 'for p; do [ -f "$p" ] || echo "$p"; done', "_", *paths],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.splitlines()


def list_dir(path: str) -> list[str] | None:
    """A folder's entries in the sandbox, folders ending in "/", or None if it is not a folder."""
    result = subprocess.run(
        ["docker", "exec", os.environ["SANDBOX_CONTAINER"], "sh", "-c", '[ -d "$0" ] && ls -1Ap "$0"', path],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return None
    return [line for line in result.stdout.splitlines() if line not in ("./", "../")]


def read_head(path: str, limit: int) -> tuple[bytes, int]:
    """The first `limit` bytes of a file in the sandbox, and the file's full size."""
    result = subprocess.run(
        ["docker", "exec", os.environ["SANDBOX_CONTAINER"], "sh", "-c", 'stat -c %s "$0" && head -c "$1" "$0"', path, str(limit)],
        capture_output=True,
        check=True,
    )
    size, _, data = result.stdout.partition(b"\n")
    return data, int(size)
