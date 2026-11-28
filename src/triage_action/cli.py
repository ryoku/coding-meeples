"""Comando `triage-action`: legge l'ambiente di GitHub Actions e avvia il job richiesto."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from triage_action.github import GitHubClient
from triage_action.outcome import run_outcome
from triage_action.pre_merge import run_pre_merge
from triage_action.service import ServiceClient


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="triage-action",
                                     description="Job di triage per GitHub Actions")
    sub = parser.add_subparsers(dest="job", required=True)
    sub.add_parser("pre-merge", help="valuta la PR, salva la scheda e commenta")
    sub.add_parser("outcome", help="registra l'esito osservato sulla PR")
    return parser


def _read_event(env: dict) -> dict | None:
    try:
        return json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        print(f"triage: GITHUB_EVENT_PATH illeggibile ({type(e).__name__})", file=sys.stderr)
        return None


def _service(env: dict) -> ServiceClient | None:
    if env.get("TRIAGE_SERVICE_URL") and env.get("TRIAGE_API_TOKEN"):
        return ServiceClient(env["TRIAGE_SERVICE_URL"], env["TRIAGE_API_TOKEN"])
    return None


def _missing(env: dict, names: tuple[str, ...]) -> list[str]:
    return [n for n in names if not env.get(n)]


def _pre_merge(env: dict) -> int:
    missing = _missing(env, ("GITHUB_EVENT_PATH", "GITHUB_REPOSITORY"))
    if missing:  # senza PR la scansione dei segreti non può partire: fail-closed
        print("triage: variabili mancanti: " + ", ".join(missing), file=sys.stderr)
        return 1
    event = _read_event(env)
    if event is None:
        return 1
    repo = env["GITHUB_REPOSITORY"]
    github = GitHubClient(env.get("GITHUB_API_URL") or "https://api.github.com",
                          env.get("GITHUB_TOKEN") or "", repo)
    return run_pre_merge(event=event, repo=repo, repo_dir=Path(env.get("GITHUB_WORKSPACE") or "."),
                         needs_json=env.get("TRIAGE_NEEDS") or "{}", service=_service(env),
                         github=github, summary_path=env.get("GITHUB_STEP_SUMMARY") or None,
                         out_path=Path(env.get("TRIAGE_OUT") or "triage-assessment.json"))


def _outcome(env: dict) -> int:
    missing = _missing(env, ("GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "GITHUB_REPOSITORY",
                             "TRIAGE_SERVICE_URL", "TRIAGE_API_TOKEN"))
    if missing:  # es. PR di Dependabot, senza secret: un dato perso non rende rossa la PR
        print("triage: attenzione, variabili mancanti, esito non registrato: " + ", ".join(missing),
              file=sys.stderr)
        return 0
    event = _read_event(env)
    if event is None:  # un dato perso non deve rendere rossa la PR
        return 0
    return run_outcome(event_name=env["GITHUB_EVENT_NAME"], event=event,
                       repo=env["GITHUB_REPOSITORY"], service=_service(env),
                       summary_path=env.get("GITHUB_STEP_SUMMARY") or None)


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    env = dict(os.environ)
    return _pre_merge(env) if args.job == "pre-merge" else _outcome(env)


if __name__ == "__main__":
    sys.exit(main())
