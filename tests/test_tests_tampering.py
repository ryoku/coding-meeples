from tests.helpers import cs, fc, finding, rules, run_pm


def test_deleted_test_file(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/cart.spec.ts", status="D"))))
    assert finding(a, "V5.deleted").tier == 2


def test_test_moved_out_of_test_tree(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/cart_helper.ts",
                             old_path="apps/storefront/cart.spec.ts", status="R"))))
    assert "V5.deleted" in rules(a)


def test_java_disabled_annotation(pre_ctx):
    path = "apps/storefront/src/test/java/CartTest.java"
    ch = cs(fc(path, lines=("    @Disabled", "void x() {}")))
    assert finding(run_pm(pre_ctx(ch)), "V5.disabled").evidence == [f"{path}: @Disabled"]


def test_ts_skip_in_spec(pre_ctx):
    ch = cs(fc("apps/storefront/cart.spec.ts", lines=("it.skip('x', () => {})",)))
    assert "V5.disabled" in rules(run_pm(pre_ctx(ch)))


def test_stream_skip_in_production_code_is_ignored(pre_ctx):
    ch = cs(fc("apps/storefront/src/main/java/Cart.java", lines=("items.stream().skip(1)",)))
    assert "V5.disabled" not in rules(run_pm(pre_ctx(ch)))
