"""Validator di pre-merge: controlli di contesto C1-C3 e validazioni V3-V6."""

from __future__ import annotations

import re
from collections.abc import Callable

import pathspec

from triage.diff import normalize_path
from triage.engine import Context, Validator
from triage.config import SizePolicy
from triage.diff import ChangeSet
from triage.models import Finding, SizeStats
from triage.validators.secrets import SecretsValidator


def _spec(patterns: list[str]) -> pathspec.PathSpec:
    return pathspec.PathSpec.from_lines("gitignore", patterns)


def _all_paths(ctx: Context) -> list[str]:
    return sorted({normalize_path(p) for p in ctx.change.paths()})


def _component(ctx: Context):
    if ctx.intake is None or ctx.intake.component is None:
        return None
    return ctx.catalog.components.get(ctx.intake.component)


class LinkedStoriesValidator:
    id = "C0"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        keys = list(dict.fromkeys(ctx.linked_stories))
        if len(keys) < 2:
            return []
        return [Finding(rule="C0.multiple_stories", tier=2,
                        evidence=["PR collegata a più storie: " + ", ".join(keys)])]


class IntakeLinkValidator:
    id = "C1"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        if ctx.intake is None:
            return [Finding(rule="C1.intake", tier=2, evidence=["nessuna valutazione di intake"])]
        if not ctx.intake.eligible:
            return [Finding(rule="C1.intake", tier=2,
                            evidence=[f"storia non idonea ({ctx.intake.status})"])]
        assessed = ctx.intake.artifact_versions.get("request")
        current = ctx.current_request_hash
        if not assessed or not current:
            return [Finding(rule="C1.request_version", tier=2,
                            evidence=["versione della request non verificabile"])]
        if assessed != current:
            return [Finding(rule="C1.request_changed", tier=2,
                            evidence=["storia modificata dopo la valutazione di intake: rieseguire P1"])]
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


def size_stats(change: ChangeSet, ignore: list[str]) -> SizeStats:
    skip = _spec(ignore)
    kept = [f for f in change.files if not skip.match_file(normalize_path(f.path))]
    lines = sum((f.added or 0) + (f.deleted or 0) for f in kept)
    dirs = {normalize_path(f.path).split("/")[0] if "/" in normalize_path(f.path) else "."
            for f in kept}
    return SizeStats(lines=lines, files=len(kept), top_dirs=sorted(dirs))


def size_tier(stats: SizeStats, policy: SizePolicy) -> int:
    def over(t) -> bool:
        return stats.lines > t.lines or stats.files > t.files or len(stats.top_dirs) > t.top_dirs

    if over(policy.tier_2):
        return 2
    return 1 if over(policy.tier_1) else 0


def _describe(stats: SizeStats) -> str:
    n = len(stats.top_dirs)
    return f"{stats.lines} righe, {stats.files} file, {n} {'cartella' if n == 1 else 'cartelle'}"


class SizeValidator:
    id = "V4"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        pol = ctx.policy.pre_merge.size
        stats = size_stats(ctx.change, pol.ignore)
        ctx.size = stats
        out = [Finding(rule="V4.size", tier=size_tier(stats, pol), evidence=[_describe(stats)])]
        if ctx.story_history:
            total = SizeStats(
                lines=stats.lines + sum(h.lines for h in ctx.story_history),
                files=stats.files + sum(h.files for h in ctx.story_history),
                top_dirs=sorted(set(stats.top_dirs).union(*(h.top_dirs for h in ctx.story_history))),
            )
            out.append(Finding(
                rule="V4.story_size", tier=size_tier(total, pol),
                evidence=[f"storia: {_describe(total)} su {len(ctx.story_history) + 1} PR"],
            ))
        return out


class TestTamperingValidator:
    """V5: test eliminati o disattivati per far passare la CI."""

    __test__ = False  # non è una classe di test per pytest
    id = "V5"
    checkpoints = {"pre_merge"}

    def run(self, ctx: Context) -> list[Finding]:
        pol = ctx.policy.pre_merge.tests
        is_test = _spec(pol.globs).match_file
        patterns = [re.compile(p) for p in pol.disable_patterns]
        deleted: list[str] = []
        disabled: list[str] = []
        for f in ctx.change.files:
            path = normalize_path(f.path)
            if f.status == "D" and is_test(path):
                deleted.append(path)
            elif f.status == "R" and f.old_path:
                old = normalize_path(f.old_path)
                if is_test(old) and not is_test(path):
                    deleted.append(old)
            if is_test(path):
                disabled += [f"{path}: {line.strip()}" for line in f.added_lines
                             if any(p.search(line) for p in patterns)]
        out: list[Finding] = []
        if deleted:
            out.append(Finding(rule="V5.deleted", tier=2, evidence=deleted))
        if disabled:
            out.append(Finding(rule="V5.disabled", tier=2, evidence=disabled))
        return out


def pre_merge_validators(gitleaks_runner: Callable | None = None) -> list[Validator]:
    return [LinkedStoriesValidator(), IntakeLinkValidator(), RepoMatchValidator(), ComponentPathValidator(),
            SensitivePathsValidator(), SizeValidator(),
            TestTamperingValidator(), SecretsValidator(gitleaks_runner)]
