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
    added: int | None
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


def _parse_patch(raw: str) -> dict[str, tuple[int, int, list[str]]]:
    """path → (righe aggiunte, righe rimosse, testo delle righe aggiunte).

    I conteggi vengono dal patch (con --text) e non da --numstat: numstat segnala
    "binario" un file marcato `-diff` in .gitattributes e nasconderebbe le righe.
    """
    out: dict[str, tuple[int, int, list[str]]] = {}
    current: str | None = None
    old_name: str | None = None
    in_header = False
    for line in raw.splitlines():
        if line.startswith("diff --git "):
            in_header, current, old_name = True, None, None
        elif in_header and line.startswith("--- "):
            t = line[4:].rstrip("\t")
            old_name = t[2:] if t.startswith("a/") else None
        elif in_header and line.startswith("+++ "):
            t = line[4:].rstrip("\t")
            current = t[2:] if t.startswith("b/") else old_name  # file eliminato: /dev/null
            if current is not None:
                out.setdefault(current, (0, 0, []))
        elif line.startswith("@@"):
            in_header = False
        elif not in_header and current is not None and line[:1] in "+-":
            a, d, text = out[current]
            if line[0] == "+":
                text.append(line[1:])
                out[current] = (a + 1, d, text)
            else:
                out[current] = (a, d + 1, text)
    return out


def resolve_ref(repo_dir: Path, ref: str) -> str:
    """SHA del commit a cui punta `ref`. Rifiuta valori che git leggerebbe come opzioni."""
    if ref.startswith("-"):
        raise GitError(f"riferimento non valido: {ref!r}")
    return _git(repo_dir, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").strip()


# Opzioni che rendono l'output indipendente dalla configurazione e dai .gitattributes
# del repository (un `-diff` o `diff.noprefix` non devono nascondere le righe aggiunte).
_STABLE = ["--text", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"]


def read_changeset(repo_dir: Path, base: str, head: str) -> ChangeSet:
    rng = f"{resolve_ref(repo_dir, base)}...{resolve_ref(repo_dir, head)}"
    names = _parse_name_status(_git(repo_dir, "diff", "-z", "-M", "--name-status", rng))
    patch = _parse_patch(_git(repo_dir, "diff", "-M", "-U0", "--no-color", *_STABLE, rng))
    files = []
    for path, (status, old) in names.items():
        added, deleted, lines = patch.get(path, (0, 0, []))
        files.append(FileChange(path, old, status, added, deleted, tuple(lines)))
    return ChangeSet(tuple(files))
