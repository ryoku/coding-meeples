"""Testo del commento sulla PR e del riepilogo del job (Markdown)."""

from __future__ import annotations

from triage_action.github import MARKER

LABEL_HINT = "Siete in disaccordo? Mettete la label `triage-too-high` o `triage-too-low`."
SHADOW_NOTE = "In shadow il triage non blocca la PR, tranne in caso di segreti."
NOT_SAVED = "La scheda non è stata registrata nel servizio."
NO_REASONS = "Nessun motivo per alzare il tier."

# Sostituto del backtick nel testo dinamico: U+02B9 (ʹ) ha un aspetto simile ma non chiude lo span.
_BACKTICK_STAND_IN = "ʹ"


def inert(text: str) -> str:
    """Testo dinamico reso inerte: uno span di codice inline che il testo non può chiudere."""
    flat = " ".join(str(text).replace("`", _BACKTICK_STAND_IN).split())
    return f"`{flat}`" if flat else ""


def _reason(finding: dict) -> str:
    evidence = inert("; ".join(finding.get("evidence") or []))
    return f"- {finding['rule']}: {evidence}" if evidence else f"- {finding['rule']}"


def _reasons(findings: list[dict]) -> list[str]:
    return [_reason(f) for f in findings if f.get("tier", 0) > 0 or f.get("always_block")]


def render_assessment(assessment: dict, story_key: str, saved: bool) -> str:
    mode = assessment["mode"]
    head = (f"Triage pre-merge ({mode}): tier {assessment['tier']} · storia {story_key}"
            f" · {assessment['policy_version']}")
    reasons = _reasons(assessment.get("findings") or [])
    lines = [MARKER, head, ""]
    lines += ["Motivi:", *reasons] if reasons else [NO_REASONS]
    errors = assessment.get("errors") or []
    if errors:
        lines += ["", "Errori:", *(f"- {inert(e)}" for e in errors)]
    lines += ["", LABEL_HINT]
    if mode == "shadow":
        lines += [SHADOW_NOTE]
    if not saved:
        lines += [NOT_SAVED]
    return "\n".join(lines) + "\n"


def render_secrets_only(result: dict, reason: str) -> str:
    lines = [MARKER, f"Triage non disponibile ({reason}): controllati solo i segreti.", ""]
    if result.get("blocked"):
        lines += ["Segreti: la PR è bloccata.", *_reasons(result.get("findings") or [])]
    else:
        lines += ["Nessun segreto trovato."]
    return "\n".join(lines) + "\n"
