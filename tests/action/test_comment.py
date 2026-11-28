from triage_action.comment import render_assessment, render_secrets_only
from triage_action.github import MARKER


def _assessment(findings=(), errors=(), tier=1, mode="shadow"):
    return {"tier": tier, "mode": mode, "policy_version": "config@a1b2c3d4e5f6",
            "findings": list(findings), "errors": list(errors)}


def _f(rule, tier=1, evidence=(), always_block=False):
    return {"rule": rule, "tier": tier, "always_block": always_block, "evidence": list(evidence)}


def test_render_assessment_lists_reasons_and_label_hint():
    body = render_assessment(_assessment([
        _f("V4.size", evidence=["412 righe su 11 file", "soglia tier 1: 300 righe"]),
        _f("C3.outside_component", evidence=["apps/admin/b.ts"]),
        _f("V5.info", tier=0, evidence=["ignorato"]),
    ]), "123456", saved=True)
    lines = body.splitlines()
    assert lines[0] == MARKER
    assert lines[1] == "Triage pre-merge (shadow): tier 1 · storia 123456 · config@a1b2c3d4e5f6"
    assert "- V4.size: `412 righe su 11 file; soglia tier 1: 300 righe`" in lines
    assert "- C3.outside_component: `apps/admin/b.ts`" in lines
    assert "V5.info" not in body
    assert "Siete in disaccordo? Mettete la label `triage-too-high` o `triage-too-low`." in lines
    assert "In shadow il triage non blocca la PR, tranne in caso di segreti." in lines
    assert "Errori" not in body and "non è stata registrata" not in body


def test_render_assessment_enforce_shows_mode_without_shadow_note():
    body = render_assessment(_assessment(tier=2, mode="enforce"), "123456", saved=True)
    lines = body.splitlines()
    assert lines[1] == "Triage pre-merge (enforce): tier 2 · storia 123456 · config@a1b2c3d4e5f6"
    assert "In shadow" not in body
    assert "Siete in disaccordo? Mettete la label `triage-too-high` o `triage-too-low`." in lines


def test_render_assessment_without_reasons_and_with_errors():
    body = render_assessment(_assessment(
        [_f("V6.secret", tier=0, always_block=True, evidence=["a.ts:1 k"])],
        errors=["intake: ValueError: `boom`"], tier=0), "1", saved=True)
    assert "- V6.secret: `a.ts:1 k`" in body
    assert "Errori:" in body and "- `intake: ValueError: ʹboomʹ`" in body
    empty = render_assessment(_assessment(tier=0), "1", saved=True)
    assert "Nessun motivo per alzare il tier." in empty


def test_render_assessment_escapes_backticks():
    body = render_assessment(_assessment([
        _f("V3.stop", evidence=["`x` <!-- y --> **z**\nriga due"])]), "1", saved=True)
    line = next(ln for ln in body.splitlines() if ln.startswith("- V3.stop"))
    assert line == "- V3.stop: `ʹxʹ <!-- y --> **z** riga due`"
    assert line.count("`") == 2


def test_render_assessment_not_saved_note():
    body = render_assessment(_assessment(), "1", saved=False)
    assert "La scheda non è stata registrata nel servizio." in body.splitlines()


def test_render_secrets_only_clean_and_blocked():
    clean = render_secrets_only({"findings": [], "blocked": False}, "servizio non disponibile")
    assert clean.splitlines()[0] == MARKER
    assert "Triage non disponibile (servizio non disponibile): controllati solo i segreti." in clean
    assert "Nessun segreto trovato." in clean
    blocked = render_secrets_only({"blocked": True, "findings": [
        _f("V6.secret", tier=2, always_block=True, evidence=["a`.ts:1 k"])]}, "CI non verde")
    assert "- V6.secret: `aʹ.ts:1 k`" in blocked and "bloccata" in blocked
