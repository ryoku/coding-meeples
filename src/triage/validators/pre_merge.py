"""Validator di pre-merge: controlli di contesto C1-C3 e validazioni V3-V6."""

from __future__ import annotations

from collections.abc import Callable

import pathspec

from triage.diff import normalize_path
from triage.engine import Context, Validator
from triage.models import Finding


def _spec(patterns: list[str]) -> pathspec.PathSpec:
    return pathspec.PathSpec.from_lines("gitignore", patterns)


def _all_paths(ctx: Context) -> list[str]:
    return sorted({normalize_path(p) for p in ctx.change.paths()})


def _component(ctx: Context):
    if ctx.intake is None or ctx.intake.component is None:
        return None
    return ctx.catalog.components.get(ctx.intake.component)


class IntakeLinkValidator:
    id = "C1"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        if ctx.intake is None:
            return [Finding(rule="C1.intake", tier=2, evidence=["nessuna valutazione di intake"])]
        if not ctx.intake.eligible:
            return [Finding(rule="C1.intake", tier=2,
                            evidence=[f"storia non idonea ({ctx.intake.status})"])]
        return []


class RepoMatchValidator:
    id = "C2"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        comp = _component(ctx)
        if comp is None or comp.repo == ctx.repo:
            return []
        return [Finding(rule="C2.repo_mismatch", tier=ctx.policy.pre_merge.repo_mismatch_tier,
                        evidence=[f"{ctx.repo} ≠ {comp.repo}"])]


class ComponentPathValidator:
    id = "C3"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        comp = _component(ctx)
        base = normalize_path(comp.path) if comp and comp.path else ""
        if not base:
            return []
        outside = [p for p in _all_paths(ctx) if p != base and not p.startswith(base + "/")]
        if not outside:
            return []
        return [Finding(rule="C3.outside_component", tier=1, evidence=outside)]


class SensitivePathsValidator:
    id = "V3"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        pol = ctx.policy.pre_merge.paths
        stop, tier_1 = _spec(pol.stop), _spec(pol.tier_1)
        paths = _all_paths(ctx)
        hit_stop = [p for p in paths if stop.match_file(p)]
        hit_t1 = [p for p in paths if tier_1.match_file(p) and p not in hit_stop]
        out: list[Finding] = []
        if hit_stop:
            out.append(Finding(rule="V3.stop", tier=2, evidence=hit_stop))
        if hit_t1:
            out.append(Finding(rule="V3.tier_1", tier=1, evidence=hit_t1))
        return out


def pre_merge_validators(gitleaks_runner: Callable | None = None) -> list[Validator]:
    return [IntakeLinkValidator(), RepoMatchValidator(), ComponentPathValidator(),
            SensitivePathsValidator()]
