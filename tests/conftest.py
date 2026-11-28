from pathlib import Path

import pytest

from triage.config import load_catalog, load_policy

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config"


@pytest.fixture
def catalog_path() -> Path:
    return CONFIG / "catalog.example.yaml"


@pytest.fixture
def policy_path() -> Path:
    return CONFIG / "policy.example.yaml"


@pytest.fixture
def catalog(catalog_path):
    return load_catalog(catalog_path)


@pytest.fixture
def policy(policy_path):
    return load_policy(policy_path)


@pytest.fixture
def ctx_intake(catalog, policy):
    from triage.engine import Context

    return Context(checkpoint="intake", catalog=catalog, policy=policy, story_key="123")


@pytest.fixture
def ctx_for(catalog, policy):
    from triage.engine import Context
    from triage.validators.intake import tier_floor_for

    def build(request):
        return Context(
            checkpoint="intake",
            catalog=catalog,
            policy=policy,
            story_key=request.key,
            request=request,
            tier_floor=tier_floor_for(request, catalog, policy),
        )

    return build


class GitRepo:
    def __init__(self, root: Path):
        import subprocess

        self.root = root
        self._run = lambda *a: subprocess.run(
            ["git", *a], cwd=root, check=True, capture_output=True, text=True
        ).stdout.strip()
        self._run("init", "-q", "-b", "main")
        self._run("config", "user.name", "Test")
        self._run("config", "user.email", "test@example.com")
        self._run("config", "commit.gpgsign", "false")

    def write(self, path: str, text: str) -> None:
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    def write_bytes(self, path: str, data: bytes) -> None:
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    def rm(self, path: str) -> None:
        (self.root / path).unlink()

    def mv(self, a: str, b: str) -> None:
        (self.root / b).parent.mkdir(parents=True, exist_ok=True)
        (self.root / a).rename(self.root / b)

    def commit(self, msg: str) -> str:
        self._run("add", "-A")
        self._run("commit", "-q", "-m", msg)
        return self._run("rev-parse", "HEAD")


@pytest.fixture
def git_repo(tmp_path):
    return GitRepo(tmp_path)


@pytest.fixture
def pre_ctx(catalog, policy):
    from tests.helpers import NOW
    from triage.engine import Context
    from triage.models import Assessment, Controls, new_assessment_id

    def build(change, *, repo="acme/shop-web", component="storefront-ui",
              intake_eligible=True, story_history=(),
              request_hash="sha256:" + "a" * 64,
              current_request_hash="sha256:" + "a" * 64, linked_stories=()):
        intake = Assessment(
            assessment_id=new_assessment_id(), story_key="123", checkpoint="intake",
            mode="shadow", policy_version="p", catalog_version="c", created_at=NOW,
            eligible=intake_eligible, tier=0 if intake_eligible else 2, tier_floor=0,
            status="eligible" if intake_eligible else "needs_info",
            component=component, repo=catalog.components[component].repo,
            findings=[], errors=[],
            controls=Controls(min_approvals=1, code_owner_required=False,
                              blocked=False, override_allowed=False),
            artifact_versions={"request": request_hash} if request_hash is not None else {},
        )
        return Context(
            checkpoint="pre_merge", catalog=catalog, policy=policy, story_key="123",
            tier_floor=intake.tier_floor, change=change, repo=repo, intake=intake,
            story_history=list(story_history), repo_dir=Path("."), base="b", head="h",
            current_request_hash=current_request_hash,
            linked_stories=list(linked_stories),
        )

    return build


@pytest.fixture
def pre_ctx_git(pre_ctx):
    from tests.helpers import cs, fc

    return pre_ctx(cs(fc("apps/storefront/a.ts")))
