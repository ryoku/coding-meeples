import pytest

from triage.config import ConfigError
from triage_service.config_source import ConfigSource
from triage_service.settings import Settings


def test_config_source_version_is_commit(config_dir):
    sha = config_dir._run("rev-parse", "HEAD")
    cfg = ConfigSource(config_dir.root).current()
    assert cfg.version == "config@" + sha[:12]
    assert "storefront-ui" in cfg.catalog.components and cfg.tracker.statuses.trigger == "Pronto per l'agente"


def test_config_source_reloads_on_new_commit(config_dir):
    src = ConfigSource(config_dir.root)
    first = src.current()
    config_dir.write("policy.yaml", (config_dir.root / "policy.yaml").read_text().replace("max_story_points: 3", "max_story_points: 5"))
    config_dir.commit("soglia")
    second = src.current()
    assert second.version != first.version and second.policy.intake.max_story_points == 5


def test_config_source_refuses_dirty_tree(config_dir):
    config_dir.write("catalog.yaml", "version: 0.1\ncomponents: {}\n")
    with pytest.raises(ConfigError, match="non committate"):
        ConfigSource(config_dir.root).current()


def test_config_source_invalid_tracker_yaml(config_dir):
    config_dir.write("tracker.yaml", "tracker: wrike\n")
    config_dir.commit("rotto")
    with pytest.raises(ConfigError):
        ConfigSource(config_dir.root).current()


def test_settings_reports_missing_vars():
    with pytest.raises(ConfigError) as e:
        Settings.from_env({"WRIKE_TOKEN": "segreto"})
    assert "TRIAGE_DATABASE_URL" in str(e.value) and "segreto" not in str(e.value)


def test_config_source_reads_committed_content_not_worktree(config_dir):
    # file modificato su disco ma nascosto a `git status` (skip-worktree, come un pull a metà)
    config_dir._run("update-index", "--skip-worktree", "policy.yaml")
    text = (config_dir.root / "policy.yaml").read_text()
    config_dir.write("policy.yaml", text.replace("max_story_points: 3", "max_story_points: 9"))
    assert ConfigSource(config_dir.root).current().policy.intake.max_story_points == 3
