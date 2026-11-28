"""The shared folder: ./files on the host is /files in the sandbox."""

from pathlib import Path

FILES_DIR = Path(__file__).resolve().parents[2] / "files"


def host_path(path: str) -> Path:
    """/files/a.csv or a.csv -> that file on the host."""
    return FILES_DIR / path.removeprefix("/files/")
