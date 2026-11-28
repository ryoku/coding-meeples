from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


def _load(name: str) -> dict:
    return yaml.safe_load((ROOT / "actions" / name / "action.yml").read_text(encoding="utf-8"))


def _runs(action: dict) -> list[str]:
    return [s["run"] for s in action["runs"]["steps"] if "run" in s]


def test_pre_merge_action_shape():
    a = _load("pre-merge")
    assert a["runs"]["using"] == "composite"
    assert {"service-url", "token", "needs"} <= a["inputs"].keys()
    assert all(a["inputs"][k]["required"] for k in ("service-url", "token", "needs"))
    steps = a["runs"]["steps"]
    assert any("sha256sum -c" in s.get("run", "") for s in steps)
    run_step = next(s for s in steps if "triage-action pre-merge" in s.get("run", ""))
    assert run_step["id"] == "run"
    assert {"TRIAGE_SERVICE_URL", "TRIAGE_API_TOKEN", "TRIAGE_NEEDS", "GITHUB_TOKEN", "TRIAGE_OUT"} <= run_step["env"].keys()
    upload = next(s for s in steps if s.get("uses", "").startswith("actions/upload-artifact@"))
    assert upload["if"] == "always()"
    assert upload["with"]["name"] == "triage-assessment"
    assert upload["with"]["path"] == "${{ runner.temp }}/triage-assessment.json"
    assert upload["with"]["if-no-files-found"] == "ignore"
    # dopo una scansione pulita il caricamento dell'artefatto non può rendere rosso il job
    assert upload["continue-on-error"] is True and upload["with"]["overwrite"] is True


def test_pre_merge_gitleaks_pinned_and_verified():
    steps = _load("pre-merge")["runs"]["steps"]
    step = next(s for s in steps if "sha256sum -c" in s.get("run", ""))
    assert step["env"]["GITLEAKS_VERSION"].startswith("8.")
    assert len(step["env"]["GITLEAKS_SHA256"]) == 64
    assert "GITHUB_PATH" in step["run"]


def test_outcomes_action_shape():
    a = _load("outcomes")
    assert a["runs"]["using"] == "composite"
    assert {"service-url", "token"} <= a["inputs"].keys()
    text = (ROOT / "actions" / "outcomes" / "action.yml").read_text(encoding="utf-8")
    assert "triage-action outcome" in text
    assert "gitleaks" not in text.lower()
    assert "actions/checkout" not in text


def test_action_inputs_not_echoed():
    for name in ("pre-merge", "outcomes"):
        a = _load(name)
        for run in _runs(a):
            assert "${{ inputs." not in run
            assert "echo" not in run or "inputs" not in run
