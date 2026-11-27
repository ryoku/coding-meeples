from tests.helpers import finding, good_request, rules
from triage.engine import assess
from triage.validators.intake import intake_validators


def run_intake(ctx):
    return assess(ctx, intake_validators(), policy_version="p", catalog_version="c")


def test_complete_request_is_eligible(ctx_for):
    a = run_intake(ctx_for(good_request()))
    assert a.eligible and a.status == "eligible" and a.tier == 0 and a.findings == []


def test_whitespace_only_criteria_count_as_missing(ctx_for):
    a = run_intake(ctx_for(good_request(acceptance_criteria=["  ", ""])))
    assert a.status == "needs_info"
    assert "V1.section.acceptance_criteria" in rules(a)


def test_unknown_component_is_needs_info_without_errors(ctx_for):
    a = run_intake(ctx_for(good_request(component="nope")))
    assert a.status == "needs_info" and a.errors == [] and a.tier_floor == 0
    assert "V1.component.unknown" in rules(a)


def test_estimate_over_threshold(ctx_for):
    a = run_intake(ctx_for(good_request(estimate=5)))
    assert finding(a, "V1.estimate.too_high").evidence == ["5 > 3"]


def test_excluded_component(ctx_for):
    a = run_intake(ctx_for(good_request(component="legacy-auth")))
    assert a.status == "excluded" and a.tier == 2


def test_excluded_type_and_label_case_insensitive(ctx_for):
    a = run_intake(ctx_for(good_request(type="Security", labels=["Compliance"])))
    assert {"V2.type", "V2.labels"} <= rules(a)


def test_high_criticality_sets_floor(ctx_for):
    a = run_intake(ctx_for(good_request(component="checkout-api")))
    assert a.eligible and a.tier == 1 and a.tier_floor == 1
    assert "V2b.criticality" in rules(a)


import pytest


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -1])
def test_non_finite_or_negative_estimate_is_invalid(ctx_for, bad):
    a = run_intake(ctx_for(good_request(estimate=bad)))
    assert a.status == "needs_info" and "V1.estimate.invalid" in rules(a)


def test_qualification_not_binding_in_v0(ctx_for, catalog):
    catalog.components["storefront-ui"].qualification.status = "not_qualified"
    a = assess(ctx_for(good_request()), intake_validators(), policy_version="p", catalog_version="c")
    assert a.eligible and a.status == "eligible"
