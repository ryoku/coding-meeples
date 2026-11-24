"""Lettura del diff di una PR (base...head) da un repository Git locale."""

from __future__ import annotations

import posixpath
import subprocess
from dataclasses import dataclass
from pathlib import Path


class GitError(RuntimeError):
    """Un comando git è terminato con errore."""


@dataclass(frozen=True)
class FileChange:
    path: str
    old_path: str | None
    status: str  # A, M, D, R, C, T
    added: int | None  # None per i file binari
    deleted: int | None
    added_lines: tuple[str, ...]


@dataclass(frozen=True)
class ChangeSet:
    files: tuple[FileChange, ...]

    def paths(self) -> set[str]:
        out: set[str] = set()
        for f in self.files:
            out.add(f.path)
            if f.old_path:
                out.add(f.old_path)
        return out


def normalize_path(p: str) -> str:
    p = p.replace("\\", "/")
    n = posixpath.normpath(p).lstrip("/")
    return "" if n == "." else n


def _git(repo_dir: Path, *args: str) -> str:
    r = subprocess.run(
        ["git", "-c", "core.quotePath=false", *args],
        cwd=repo_dir, capture_output=True, check=False,
    )
    if r.returncode != 0:
        raise GitError(r.stderr.decode("utf-8", "replace").strip() or f"git {args[0]} fallito")
    return r.stdout.decode("utf-8", "replace")


def _parse_name_status(raw: str) -> dict[str, tuple[str, str | None]]:
    """path di destinazione → (status, old_path)."""
    tok = raw.split("\0")
    out: dict[str, tuple[str, str | None]] = {}
    i = 0
    while i < len(tok) and tok[i]:
        status = tok[i][0]
        if status in "RC":
            out[tok[i + 2]] = (status, tok[i + 1])
            i += 3
        else:
            out[tok[i + 1]] = (status, None)
            i += 2
    return out


def _parse_numstat(raw: str) -> dict[str, tuple[int | None, int | None]]:
    tok = raw.split("\0")
    out: dict[str, tuple[int | None, int | None]] = {}
    i = 0
    while i < len(tok) and tok[i]:
        added, deleted, path = tok[i].split("\t", 2)
        counts = (None, None) if added == "-" else (int(added), int(deleted))
        if path == "":  # rename/copy: seguono origine e destinazione
            out[tok[i + 2]] = counts
            i += 3
        else:
            out[path] = counts
            i += 1
    return out


def _parse_added_lines(raw: str) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    current: str | None = None
    in_header = False
    for line in raw.splitlines():
        if line.startswith("diff --git "):
            in_header, current = True, None
        elif in_header and line.startswith("+++ "):
            target = line[4:].rstrip("\t")
            current = target[2:] if target.startswith("b/") else None
            if current is not None:
                out.setdefault(current, [])
        elif line.startswith("@@"):
            in_header = False
        elif not in_header and current is not None and line.startswith("+"):
            out[current].append(line[1:])
    return out


def read_changeset(repo_dir: Path, base: str, head: str) -> ChangeSet:
    rng = f"{base}...{head}"
    names = _parse_name_status(_git(repo_dir, "diff", "-z", "-M", "--name-status", rng))
    nums = _parse_numstat(_git(repo_dir, "diff", "-z", "-M", "--numstat", rng))
    lines = _parse_added_lines(_git(repo_dir, "diff", "-M", "-U0", "--no-color", rng))
    files = []
    for path, (status, old) in names.items():
        added, deleted = nums.get(path, (None, None))
        files.append(FileChange(path, old, status, added, deleted, tuple(lines.get(path, []))))
    return ChangeSet(tuple(files))
