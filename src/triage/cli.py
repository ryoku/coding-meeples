"""CLI: `triage intake`, `triage pre-merge` e `triage secrets`. Scrive la scheda di rischio JSON su stdout."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from pydantic import TypeAdapter

from triage.config import ConfigError, load_catalog, load_policy
from triage.diff import ChangeSet, GitError, read_changeset, resolve_ref
from triage.engine import Context, assess
from triage.models import Assessment, Request, SizeStats
from triage.validators import secrets
from triage.validators.intake import intake_validators, tier_floor_for
from triage.validators.pre_merge import pre_merge_validators


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="triage")
    sub = p.add_subparsers(dest="command", required=True)

    def common(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--catalog", required=True, type=Path)
        sp.add_argument("--policy", required=True, type=Path)
        sp.add_argument("--config-version", required=True)
        sp.add_argument("--out", type=Path)

    i = sub.add_parser("intake", help="valuta una request (P1)")
    i.add_argument("--request", required=True, type=Path)
    common(i)

    m = sub.add_parser("pre-merge", help="valuta una PR collegata a una storia (P2)")
    m.add_argument("--repo-dir", required=True, type=Path)
    m.add_argument("--base", required=True)
    m.add_argument("--head", required=True)
    m.add_argument("--repo", required=True)
    m.add_argument("--story-key", required=True)
    m.add_argument("--linked-story", action="append", dest="linked_stories",
                   help="chiave di una storia collegata alla PR (ripetibile)")
    m.add_argument("--intake", type=Path)
    m.add_argument("--story-history", type=Path)
    m.add_argument("--pr")
    m.add_argument("--current-request-hash")
    common(m)

    s = sub.add_parser("secrets", help="cerca segreti e manomissioni dello scanner (V6), fail-closed")
    s.add_argument("--repo-dir", required=True, type=Path)
    s.add_argument("--base", required=True)
    s.add_argument("--head", required=True)
    s.add_argument("--out", type=Path)
    return p


def _emit(assessment: Assessment, out: Path | None) -> None:
    text = json.dumps(assessment.model_dump(mode="json"), indent=2, ensure_ascii=False)
    print(text)
    if out:
        out.write_text(text + "\n", encoding="utf-8")


def _run_intake(a: argparse.Namespace, catalog, policy) -> Assessment:
    request = Request.model_validate_json(a.request.read_text(encoding="utf-8"))
    ctx = Context(
        checkpoint="intake", catalog=catalog, policy=policy, story_key=request.key,
        request=request, tier_floor=tier_floor_for(request, catalog, policy),
    )
    return assess(ctx, intake_validators(),
                  policy_version=a.config_version, catalog_version=a.config_version)


def _run_pre_merge(a: argparse.Namespace, catalog, policy) -> Assessment:
    errors: list[str] = []
    intake = None
    if a.intake:
        try:
            intake = Assessment.model_validate_json(a.intake.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            errors.append(f"intake: {type(e).__name__}: {e}")
    base, head = None, None  # senza SHA verificati V6 non può scansionare: errore, fail-closed
    try:
        base, head = resolve_ref(a.repo_dir, a.base), resolve_ref(a.repo_dir, a.head)
        change = read_changeset(a.repo_dir, base, head)
    except GitError as e:
        errors.append(f"diff: GitError: {e}")
        change = ChangeSet(())
    history = []
    if a.story_history:
        history = TypeAdapter(list[SizeStats]).validate_json(
            a.story_history.read_text(encoding="utf-8"))
    ctx = Context(
        checkpoint="pre_merge", catalog=catalog, policy=policy, story_key=a.story_key,
        linked_stories=list(dict.fromkeys(a.linked_stories or [a.story_key])),
        tier_floor=intake.tier_floor if intake else 0, change=change, repo=a.repo,
        repo_dir=a.repo_dir, base=base, head=head, pr=a.pr, intake=intake,
        story_history=history, current_request_hash=a.current_request_hash,
    )
    return assess(ctx, pre_merge_validators(), errors=errors,
                  policy_version=a.config_version, catalog_version=a.config_version)


def _run_secrets(a: argparse.Namespace) -> int:
    try:
        base, head = resolve_ref(a.repo_dir, a.base), resolve_ref(a.repo_dir, a.head)
        change = read_changeset(a.repo_dir, base, head)
        findings = secrets.scan_secrets(a.repo_dir, base, head, change)
    except Exception as e:  # noqa: BLE001 - fail-closed: senza scansione eseguita si blocca sempre
        findings = [secrets.scan_failed_finding(f"{type(e).__name__}: {e}")]
    blocked = any(f.always_block for f in findings)
    text = json.dumps({"findings": [f.model_dump(mode="json") for f in findings], "blocked": blocked},
                      indent=2, ensure_ascii=False)
    print(text)
    if a.out:
        try:
            a.out.write_text(text + "\n", encoding="utf-8")
        except OSError as e:
            # il contratto sull'artefatto è rotto: esce 1 anche se la scansione è pulita
            print(f"errore: scrittura di {a.out} non riuscita: {e}", file=sys.stderr)
            return 1
    return 1 if blocked else 0


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if args.command == "secrets":
        return _run_secrets(args)
    try:
        catalog, policy = load_catalog(args.catalog), load_policy(args.policy)
        if args.command == "intake":
            result = _run_intake(args, catalog, policy)
        else:
            result = _run_pre_merge(args, catalog, policy)
    except (ConfigError, OSError, ValueError) as e:
        print(f"errore: {e}", file=sys.stderr)
        return 2
    _emit(result, args.out)
    return 1 if args.command == "pre-merge" and result.controls.blocked else 0


if __name__ == "__main__":
    sys.exit(main())
