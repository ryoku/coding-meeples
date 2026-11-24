from triage.engine import assess, controls_for, intake_status
from triage.models import Controls, Finding


class Stub:
    def __init__(self, id, checkpoints, findings):
        self.id, self.checkpoints, self._findings = id, checkpoints, findings

    def run(self, ctx):
        return self._findings


class Boom:
    def __init__(self, id, checkpoints):
        self.id, self.checkpoints = id, checkpoints

    def run(self, ctx):
        raise RuntimeError("boom")


KW = dict(policy_version="p", catalog_version="c")


def test_tier_is_max_of_findings_and_floor(ctx_intake):
    ctx_intake.tier_floor = 1
    a = assess(ctx_intake, [Stub("a", {"intake"}, [Finding(rule="X", tier=0)])], **KW)
    assert a.tier == 1 and a.tier_floor == 1 and a.eligible


def test_validator_exception_is_fail_closed(ctx_intake):
    a = assess(ctx_intake, [Boom("v9", {"intake"})], **KW)
    assert a.tier == 2 and a.eligible is False
    assert a.errors[0].startswith("v9: RuntimeError")
    assert a.status == "needs_info"


def test_other_checkpoint_validators_are_skipped(ctx_intake):
    a = assess(ctx_intake, [Boom("p", {"pre_merge"})], **KW)
    assert a.errors == [] and a.tier == 0


def test_excluded_wins_over_needs_info():
    fs = [Finding(rule="V1.component.missing", eligible=False), Finding(rule="V2.type", eligible=False)]
    assert intake_status(fs, []) == "excluded"


def test_controls_shadow_never_blocks_without_secrets():
    c = controls_for(2, "shadow", [Finding(rule="V3.stop", tier=2)])
    assert c.blocked is False and c.override_allowed is True


def test_controls_secrets_block_in_shadow_and_forbid_override():
    c = controls_for(2, "shadow", [Finding(rule="V6.secret", tier=2, always_block=True)])
    assert c.blocked is True and c.override_allowed is False


def test_controls_enforce_tiers():
    assert controls_for(0, "enforce", []) == Controls(
        min_approvals=1, code_owner_required=False, blocked=False, override_allowed=False
    )
    assert controls_for(1, "enforce", []).min_approvals == 2
    assert controls_for(2, "enforce", []).blocked is True
