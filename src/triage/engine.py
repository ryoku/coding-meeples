"""Motore di valutazione: esegue i validator di un checkpoint e aggrega (fail-closed)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Literal, Protocol

from triage.config import Catalog, Policy
from triage.models import (
    Assessment,
    Controls,
    Finding,
    Request,
    SizeStats,
    new_assessment_id,
    request_hash,
)

if TYPE_CHECKING:
    from triage.diff import ChangeSet

MAX_TIER = 2


@dataclass
class Context:
    checkpoint: Literal["intake", "pre_merge"]
    catalog: Catalog
    policy: Policy
    story_key: str
    linked_stories: list[str] = field(default_factory=list)
    tier_floor: int = 0
    request: Request | None = None
    change: "ChangeSet | None" = None
    repo: str | None = None
    repo_dir: Path | None = None
    base: str | None = None
    head: str | None = None
    pr: str | None = None
    intake: Assessment | None = None
    story_history: list[SizeStats] = field(default_factory=list)
    size: SizeStats | None = None
    current_request_hash: str | None = None


class Validator(Protocol):
    id: str
    checkpoints: set[str]

    def run(self, ctx: Context) -> list[Finding]: ...


def controls_for(tier: int, mode: str, findings: list[Finding]) -> Controls:
    secret = any(f.always_block for f in findings)
    return Controls(
        min_approvals=1 if tier == 0 else 2,
        code_owner_required=tier >= 1,
        blocked=(mode == "enforce" and tier == MAX_TIER) or secret,
        override_allowed=tier == MAX_TIER and not secret,
    )


def intake_status(
    findings: list[Finding], errors: list[str]
) -> Literal["eligible", "needs_info", "excluded"]:
    if errors:
        return "needs_info"
    blocking = [f.rule for f in findings if not f.eligible]
    if any(r.startswith("V2.") for r in blocking):
        return "excluded"
    if any(r.startswith("V1.") for r in blocking):
        return "needs_info"
    return "eligible"


def assess(
    ctx: Context,
    validators: list[Validator],
    *,
    policy_version: str,
    catalog_version: str,
    now: datetime | None = None,
    errors: list[str] | None = None,
    findings: list[Finding] | None = None,
) -> Assessment:
    """`errors`: errori già avvenuti prima della valutazione (es. diff illeggibile).
    `findings`: finding già noti prima dei validator (es. dal parsing della descrizione);
    contano per idoneità, tier e stato come quelli dei validator."""
    findings = list(findings or [])
    errors = list(errors or [])
    for v in validators:
        if ctx.checkpoint not in v.checkpoints:
            continue
        try:
            findings += v.run(ctx)
        except Exception as e:  # fail-closed: l'errore alza il rischio
            errors.append(f"{v.id}: {type(e).__name__}: {e}")

    eligible = all(f.eligible for f in findings) and not errors
    tier = max([ctx.tier_floor] + [f.tier for f in findings])
    if errors or not eligible:
        tier = MAX_TIER

    if ctx.checkpoint == "intake":
        component = ctx.request.component if ctx.request else None
    else:
        component = ctx.intake.component if ctx.intake else None
    if component not in ctx.catalog.components:
        component = None
    if ctx.checkpoint == "intake":
        repo = ctx.catalog.components[component].repo if component else None
    else:
        repo = ctx.repo

    versions: dict[str, str] = {}
    if ctx.checkpoint == "intake":
        if ctx.request is not None:
            versions["request"] = request_hash(ctx.request)
    else:
        if ctx.current_request_hash:
            versions["request"] = ctx.current_request_hash
        if ctx.head:
            versions["commit"] = ctx.head

    return Assessment(
        assessment_id=new_assessment_id(),
        story_key=ctx.story_key,
        pr=ctx.pr,
        checkpoint=ctx.checkpoint,
        mode=ctx.policy.mode,
        policy_version=policy_version,
        catalog_version=catalog_version,
        created_at=now or datetime.now(timezone.utc),
        eligible=eligible,
        tier=tier,
        tier_floor=ctx.tier_floor,
        status=intake_status(findings, errors) if ctx.checkpoint == "intake" else None,
        component=component,
        repo=repo,
        intake_assessment_id=ctx.intake.assessment_id if ctx.intake else None,
        size=ctx.size,
        findings=findings,
        errors=errors,
        controls=controls_for(tier, ctx.policy.mode, findings),
        artifact_versions=versions,
    )
