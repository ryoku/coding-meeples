import pytest

from triage.config import ConfigError, load_catalog, load_policy


def test_example_catalog_loads(catalog):
    assert catalog.components["checkout-api"].repo == "acme/shop-backend"
    assert catalog.components["storefront-ui"].criticality == "low"
    assert catalog.components["legacy-auth"].excluded is True


def test_example_policy_loads(policy):
    assert policy.mode == "shadow"
    assert policy.intake.max_story_points == 3
    assert policy.intake.criticality_floor["high"] == 1
    assert policy.pre_merge.size.tier_2.lines == 800
    assert policy.pre_merge.repo_mismatch_tier == 2


def test_unknown_key_is_rejected(tmp_path, policy_path):
    p = tmp_path / "policy.yaml"
    p.write_text(policy_path.read_text().replace("mode: shadow", "mode: shadow\nmood: happy"))
    with pytest.raises(ConfigError, match="policy.yaml"):
        load_policy(p)


def test_invalid_yaml_is_config_error(tmp_path):
    p = tmp_path / "catalog.yaml"
    p.write_text("components: [unclosed")
    with pytest.raises(ConfigError):
        load_catalog(p)


def test_component_requires_criticality(tmp_path):
    p = tmp_path / "catalog.yaml"
    p.write_text("version: 0.1\ncomponents:\n  x:\n    repo: a/b\n")
    with pytest.raises(ConfigError):
        load_catalog(p)
