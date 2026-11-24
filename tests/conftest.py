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
