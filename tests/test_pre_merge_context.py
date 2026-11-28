from tests.helpers import cs, fc, finding, rules, run_pm


def test_missing_intake_is_tier_2(pre_ctx):
    ctx = pre_ctx(cs(fc("apps/storefront/a.ts")))
    ctx.intake = None
    a = run_pm(ctx)
    assert a.tier == 2 and "C1.intake" in rules(a)


def test_repo_mismatch(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), repo="acme/shop-backend"))
    assert "C2.repo_mismatch" in rules(a) and a.tier == 2


def test_outside_component_path_is_tier_1(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts"), fc("apps/admin/b.ts"))))
    f = finding(a, "C3.outside_component")
    assert f.tier == 1 and f.evidence == ["apps/admin/b.ts"]


def test_stop_path(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/auth/login.ts"))))
    assert finding(a, "V3.stop").tier == 2


def test_rename_out_of_sensitive_path_still_matches(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/login.ts",
                             old_path="apps/storefront/auth/login.ts", status="R"))))
    assert "V3.stop" in rules(a)


def test_tier_1_path(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/package.json"))))
    assert finding(a, "V3.tier_1").tier == 1 and a.tier == 1


def test_root_anchored_pattern(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/infra/readme.md"))))
    assert "V3.stop" not in rules(a)


def test_c1_same_version_no_finding(pre_ctx):
    assert not any(r.startswith("C1") for r in rules(run_pm(pre_ctx(cs(fc("apps/storefront/a.ts"))))))


def test_c1_request_changed(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), current_request_hash="sha256:" + "b" * 64))
    assert finding(a, "C1.request_changed").tier == 2 and a.tier == 2


def test_c1_current_hash_missing(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), current_request_hash=None))
    assert finding(a, "C1.request_version").tier == 2


def test_c1_intake_without_version(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), request_hash=None))
    assert "C1.request_version" in rules(a)


def test_v3_qualification_profile_is_tier_1(pre_ctx):
    a = run_pm(pre_ctx(cs(fc(".agentic/qualification.yaml"))))
    assert ".agentic/qualification.yaml" in finding(a, "V3.tier_1").evidence


def test_multiple_stories_tier_2(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), linked_stories=["123", "456"]))
    f = finding(a, "C0.multiple_stories")
    assert f.tier == 2 and f.evidence == ["PR collegata a più storie: 123, 456"]
    assert a.tier == 2


def test_single_story_no_c0(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), linked_stories=["123"]))
    assert "C0.multiple_stories" not in rules(a)


def test_no_linked_stories_no_c0(pre_ctx):
    assert "C0.multiple_stories" not in rules(run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")))))


def test_duplicate_linked_stories_no_c0(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), linked_stories=["123", "123"]))
    assert "C0.multiple_stories" not in rules(a)


def test_c0_evidence_deduplicated_in_order(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts")), linked_stories=["456", "123", "456"]))
    assert finding(a, "C0.multiple_stories").evidence == ["PR collegata a più storie: 456, 123"]
