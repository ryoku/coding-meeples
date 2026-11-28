"""Job `pre-merge` in shadow: valuta la PR, salva la scheda, commenta (design §5.4).

Il job fallisce solo se i segreti bloccano o se la scansione dei segreti non si è conclusa.
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import yaml

from triage import cli
from triage_action.comment import inert, render_assessment, render_secrets_only
from triage_action.events import PullRequestInfo, needs_ok, pull_request_info
from triage_action.github import GitHubClient, GitHubError, write_summary
from triage_action.linking import linked_stories
from triage_action.service import ServiceClient, ServiceUnavailable

NO_PR = "Triage: nessuna PR: nulla da valutare.\n"
UNLINKED = "Triage: PR non collegata a una storia: fuori perimetro del triage.\n"


def _warn(message: str) -> None:
    print(f"triage: {message}", file=sys.stderr)


def _payload_problem(config, intake, history) -> str | None:
    """Descrizione della prima risposta 2xx del servizio con una forma inattesa, o None."""
    if not isinstance(config, dict) or not {"catalog", "policy", "version"} <= config.keys():
        return "GET /api/v1/config: risposta senza catalog, policy o version"
    if not isinstance(config["version"], str):
        return "GET /api/v1/config: version non è una stringa"
    if not isinstance(intake, dict):
        return "GET intake: risposta non è un oggetto"
    if not isinstance(history, list):
        return "GET size-history: risposta non è una lista"
    return None


class _PreMergeJob:
    def __init__(self, *, repo: str, repo_dir: Path, service: ServiceClient | None,
                 github: GitHubClient, summary_path: str | None, out_path: Path):
        self.repo = repo
        self.repo_dir = repo_dir
        self.service = service
        self.github = github
        self.summary_path = summary_path
        self.out_path = out_path
        self.scan_code: int | None = None  # codice della CLI, noto quando la scansione dei segreti è conclusa
        self.notes: list[str] = []  # guasti non bloccanti, da riportare nel riepilogo

    def run(self, event: dict, needs_json: str) -> int:
        pr = pull_request_info(event)
        if pr is None:
            self.summary(NO_PR)
            return 0
        if not needs_ok(needs_json):
            return self.secrets_only(pr, "CI non verde", comment_if_clean=False)
        stories = linked_stories(pr.body, pr.branch)
        if not stories:
            self.summary(UNLINKED)
            return 0
        if self.service is None:
            return self.secrets_only(pr, "servizio non configurato")
        try:
            config = self.service.config()
            intake = self.service.intake(stories[0])
            history = self.service.size_history(stories[0], pr.url)
        except ServiceUnavailable as e:
            return self.secrets_only(pr, "servizio non disponibile", detail=str(e))
        problem = _payload_problem(config, intake, history)
        if problem:
            return self.secrets_only(pr, "risposta del servizio non valida", detail=problem)
        return self.assess(pr, stories, config, intake, history)

    def assess(self, pr: PullRequestInfo, stories: list[str], config: dict, intake: dict,
               history: list) -> int:
        with tempfile.TemporaryDirectory(prefix="triage-") as tmp:
            argv = self._pre_merge_argv(Path(tmp), pr, stories, config, intake, history)
            code = cli.main(argv)
        if code not in (0, 1):  # la CLI non ha valutato (config del servizio non valida): nessuna scansione
            return self.secrets_only(pr, "configurazione del servizio non valida",
                                     detail=f"triage pre-merge terminato con codice {code}")
        self.scan_code = code  # scansione conclusa; affinato sotto quando la scheda è letta
        assessment = json.loads(self.out_path.read_text(encoding="utf-8"))
        # solo i finding always_block (segreti) fanno fallire il job, qualunque sia policy.mode:
        # il blocco per tier in enforce non spetta a questo piano
        self.scan_code = 1 if any(f.get("always_block") for f in assessment["findings"]) else 0
        saved = True
        try:
            self.service.post_assessment(assessment)
        except ServiceUnavailable as e:
            saved = False
            self.note(f"scheda non registrata: {e}")
        body = render_assessment(assessment, stories[0], saved)
        self.comment(pr, body)
        self.summary(body)
        return self.scan_code

    def _pre_merge_argv(self, tmp: Path, pr: PullRequestInfo, stories: list[str], config: dict,
                        intake: dict, history: list) -> list[str]:
        catalog, policy, history_file = tmp / "catalog.yaml", tmp / "policy.yaml", tmp / "history.json"
        catalog.write_text(yaml.safe_dump(config["catalog"]), encoding="utf-8")
        policy.write_text(yaml.safe_dump(config["policy"]), encoding="utf-8")
        history_file.write_text(json.dumps(history), encoding="utf-8")
        # forma --opzione=valore: un valore che inizia con "-" non diventa un'opzione
        argv = ["pre-merge", f"--repo-dir={self.repo_dir}", f"--base={pr.base_sha}",
                f"--head={pr.head_sha}", f"--repo={self.repo}", f"--story-key={stories[0]}",
                *(f"--linked-story={key}" for key in stories), f"--pr={pr.url}",
                f"--story-history={history_file}", f"--catalog={catalog}", f"--policy={policy}",
                f"--config-version={config['version']}", f"--out={self.out_path}"]
        if intake.get("assessment") is not None:
            intake_file = tmp / "intake.json"
            intake_file.write_text(json.dumps(intake["assessment"]), encoding="utf-8")
            argv.append(f"--intake={intake_file}")
        if intake.get("current_request_hash") is not None:
            argv.append(f"--current-request-hash={intake['current_request_hash']}")
        return argv

    def secrets_only(self, pr: PullRequestInfo, reason: str, *, detail: str | None = None,
                     comment_if_clean: bool = True) -> int:
        code = cli.main(["secrets", f"--repo-dir={self.repo_dir}", f"--base={pr.base_sha}",
                         f"--head={pr.head_sha}", f"--out={self.out_path}"])
        self.scan_code = code
        result = json.loads(self.out_path.read_text(encoding="utf-8"))
        body = render_secrets_only(result, reason)
        if result.get("blocked") or comment_if_clean:
            self.comment(pr, body)
        if detail:
            self.note(detail)
        self.summary(body)
        return code

    def comment(self, pr: PullRequestInfo, body: str) -> None:
        try:
            self.github.upsert_comment(pr.number, body)
        except GitHubError as e:
            self.note(f"commento sulla PR non pubblicato: {e}")

    def note(self, message: str) -> None:
        _warn(message)
        self.notes.append(message)

    def summary(self, markdown: str) -> None:
        if self.notes:
            markdown += "\nProblemi:\n" + "".join(f"- {inert(n)}\n" for n in self.notes)
            self.notes = []
        try:
            write_summary(self.summary_path, markdown)
        except OSError as e:
            _warn(f"riepilogo non scritto: {e}")


def run_pre_merge(*, event: dict, repo: str, repo_dir: Path, needs_json: str,
                  service: ServiceClient | None, github: GitHubClient, summary_path: str | None,
                  out_path: Path) -> int:
    """Codice d'uscita del job: 1 solo se i segreti bloccano (o la loro scansione non si è conclusa)."""
    job = _PreMergeJob(repo=repo, repo_dir=Path(repo_dir), service=service, github=github,
                       summary_path=summary_path, out_path=Path(out_path))
    try:
        return job.run(event, needs_json)
    except Exception as e:  # noqa: BLE001 - un bug del glue non deve mai far passare segreti né bloccare per altro
        job.note(f"errore imprevisto: {type(e).__name__}: {e}")
        job.summary("Triage: errore imprevisto del job.\n")
        return 1 if job.scan_code is None else job.scan_code
