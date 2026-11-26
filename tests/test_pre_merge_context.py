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
