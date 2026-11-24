"""Validator di intake: V1 completezza, V2 area ammessa, V2b criticità."""

from __future__ import annotations

import math

from triage.config import Catalog, Policy
from triage.engine import Context, Validator
from triage.models import Finding, Request


def _present(text: str | None) -> bool:
    return bool(text and text.strip())


def _lower(items: list[str]) -> set[str]:
    return {i.strip().lower() for i in items}


def tier_floor_for(request: Request, catalog: Catalog, policy: Policy) -> int:
    comp = catalog.components.get(request.component or "")
    return policy.intake.criticality_floor[comp.criticality] if comp else 0


class CompletenessValidator:
    id = "V1"
    checkpoints = {"intake"}

    def run(self, ctx: Context) -> list[Finding]:
        r, pol = ctx.request, ctx.policy.intake
        out: list[Finding] = []

        def miss(rule: str, *evidence: str) -> None:
            out.append(Finding(rule=rule, eligible=False, evidence=list(evidence)))

        present = {
            "context": _present(r.context),
            "expected_behavior": _present(r.expected_behavior),
            "acceptance_criteria": any(_present(c) for c in r.acceptance_criteria),
        }
        labels = {
            "context": "Contesto",
            "expected_behavior": "Comportamento atteso",
            "acceptance_criteria": "Criteri di accettazione (almeno uno)",
        }
        for section in pol.required_sections:
            if not present[section]:
                miss(f"V1.section.{section}", f"sezione mancante o vuota: {labels[section]}")

        if not _present(r.component):
            miss("V1.component.missing", "componente non indicato")
        elif r.component not in ctx.catalog.components:
            miss("V1.component.unknown", f"componente non presente nel catalogo: {r.component}")

        if r.estimate is None:
            miss("V1.estimate.missing", "stima non indicata")
        elif not math.isfinite(r.estimate) or r.estimate < 0:
            miss("V1.estimate.invalid", f"stima non valida: {r.estimate}")
        elif r.estimate > pol.max_story_points:
            miss("V1.estimate.too_high", f"{r.estimate:g} > {pol.max_story_points:g}")

        if not _present(r.type):
            miss("V1.type.missing", "tipo non indicato")
        return out


class AreaValidator:
    id = "V2"
    checkpoints = {"intake"}

    def run(self, ctx: Context) -> list[Finding]:
        r, pol = ctx.request, ctx.policy.intake
        out: list[Finding] = []
        comp = ctx.catalog.components.get(r.component or "")
        if comp and comp.excluded:
            out.append(Finding(rule="V2.component", eligible=False,
                               evidence=[f"componente escluso: {r.component}"]))
        if r.type and r.type.strip().lower() in _lower(pol.excluded_types):
            out.append(Finding(rule="V2.type", eligible=False,
                               evidence=[f"tipo escluso: {r.type}"]))
        hit = sorted(_lower(r.labels) & _lower(pol.excluded_labels))
        if hit:
            out.append(Finding(rule="V2.labels", eligible=False,
                               evidence=[f"etichette escluse: {', '.join(hit)}"]))
        return out


class CriticalityValidator:
    id = "V2b"
    checkpoints = {"intake"}

    def run(self, ctx: Context) -> list[Finding]:
        floor = tier_floor_for(ctx.request, ctx.catalog, ctx.policy)
        if floor == 0:
            return []
        crit = ctx.catalog.components[ctx.request.component].criticality
        return [Finding(rule="V2b.criticality", tier=floor,
                        evidence=[f"criticità {crit} → tier minimo {floor}"])]


def intake_validators() -> list[Validator]:
    return [CompletenessValidator(), AreaValidator(), CriticalityValidator()]
