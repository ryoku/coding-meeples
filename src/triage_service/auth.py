"""Autenticazione dell'Action: un token per repository, salvato solo come hash."""

from __future__ import annotations

import hashlib
import hmac
import re
from collections.abc import Mapping
from pathlib import Path

import yaml

from triage.config import ConfigError

_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")


def load_api_tokens(path: Path) -> dict[str, str]:
    """YAML `{repo: sha256 esadecimale del token}`."""
    try:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as e:
        raise ConfigError(f"{Path(path).name}: {e}") from e
    if not isinstance(data, dict) or not data:
        raise ConfigError(f"{Path(path).name}: atteso un elenco repo → hash del token")
    bad = [str(repo) for repo, h in data.items()
           if not isinstance(repo, str) or not isinstance(h, str) or not _SHA256_HEX.match(h)]
    if bad:  # solo i nomi dei repo: mai i valori
        raise ConfigError(f"{Path(path).name}: hash non valido per " + ", ".join(bad))
    return dict(data)


def caller_repo(authorization: str | None, tokens: Mapping[str, str]) -> str | None:
    """Repo associato al token `Bearer`, o `None` se assente o sconosciuto."""
    if not authorization:
        return None
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    digest = hashlib.sha256(token.strip().encode("utf-8")).hexdigest()
    found = None
    for repo, expected in tokens.items():  # nessuna uscita anticipata
        if hmac.compare_digest(digest, expected):
            found = repo
    return found
