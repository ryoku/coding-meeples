"""Job `outcome`: registra sul servizio gli esiti osservati sulla PR (design §5.5).

Esce sempre con 0: un dato perso non deve rendere rossa la PR.
"""

from __future__ import annotations

import sys

from triage_action.comment import inert
from triage_action.events import outcome_from_event, pull_request_info
from triage_action.github import write_summary
from triage_action.linking import linked_stories
from triage_action.service import ServiceClient, ServiceUnavailable


def _summary(summary_path: str | None, line: str) -> None:
    try:
        write_summary(summary_path, line + "\n")
    except OSError as e:
        print(f"triage: riepilogo non scritto: {e}", file=sys.stderr)


def run_outcome(*, event_name: str, event: dict, repo: str, service: ServiceClient,
                summary_path: str | None) -> int:
    try:
        _record(event_name, event, repo, service, summary_path)
    except Exception as e:  # noqa: BLE001 - un bug del glue non deve rendere rossa la PR
        message = f"{type(e).__name__}: {e}"
        print(f"triage: errore imprevisto: {message}", file=sys.stderr)
        _summary(summary_path, f"Triage: errore imprevisto: {inert(message)}")
    return 0


def _record(event_name: str, event: dict, repo: str, service: ServiceClient,
            summary_path: str | None) -> None:
    if not isinstance(event, dict):
        _summary(summary_path, "Triage: evento non valido: nessun esito da registrare.")
        return
    outcome = outcome_from_event(event_name, event, repo)
    if outcome is None:
        _summary(summary_path, "Triage: nessun esito da registrare.")
        return
    pr = pull_request_info(event)
    stories = linked_stories(pr.body, pr.branch) if pr else []
    if not stories:
        _summary(summary_path, "Triage: PR non collegata a una storia: fuori perimetro.")
        return
    outcome["story_key"] = stories[0]
    try:
        recorded = service.post_outcome(outcome)
    except ServiceUnavailable as e:
        print(f"triage: esito non registrato: {e}", file=sys.stderr)
        _summary(summary_path, f"Triage: esito non registrato: {inert(str(e))}")
        return
    line = f"registrato: {outcome['kind']}" if recorded else f"già registrato: {outcome['kind']}"
    _summary(summary_path, f"Triage: {line}.")
