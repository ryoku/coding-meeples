"""Contratti generici fra il servizio e gli adapter dei tracker."""

from __future__ import annotations

from dataclasses import dataclass, field

from triage.models import Finding, Request


class TrackerError(RuntimeError):
    """Tracker irraggiungibile o risposta non valida. Non contiene mai credenziali."""


@dataclass
class MappingResult:
    request: Request
    findings: list[Finding] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
