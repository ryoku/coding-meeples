"""Collegamento PR → storie Wrike (funzioni pure)."""

from __future__ import annotations

import re

_BODY = re.compile(r"open\.htm\?id=(\d+)|\bWrike:\s*(\d+)", re.IGNORECASE)
_BRANCH = re.compile(r"(?:^|[/\-_])wrike-(\d+)(?=$|[/\-_])", re.IGNORECASE)


def _unique(ids: list[str]) -> list[str]:
    return list(dict.fromkeys(ids))


def linked_stories(body: str | None, branch: str) -> list[str]:
    """ID delle storie collegate: dal corpo, altrimenti dal branch."""
    from_body = _unique([a or b for a, b in _BODY.findall(body or "")])
    if from_body:
        return from_body
    return _unique(_BRANCH.findall(branch))
