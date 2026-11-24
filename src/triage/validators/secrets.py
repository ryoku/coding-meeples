"""V6: segreti nei commit della PR, via gitleaks."""

from __future__ import annotations

import json
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path

from triage.engine import Context
from triage.models import Finding

GitleaksRunner = Callable[[Path, str, str], list[dict]]


def run_gitleaks(repo_dir: Path, base: str, head: str) -> list[dict]:
    with tempfile.TemporaryDirectory() as tmp:
        report = Path(tmp) / "report.json"
        try:
            r = subprocess.run(
                ["gitleaks", "git", str(repo_dir), "--log-opts", f"{base}..{head}",
                 "--report-format", "json", "--report-path", str(report),
                 "--exit-code", "0", "--redact", "--no-banner"],
                capture_output=True, text=True, check=False,
            )
        except FileNotFoundError as e:
            raise RuntimeError("gitleaks non trovato") from e
        if r.returncode != 0:
            raise RuntimeError(f"gitleaks terminato con codice {r.returncode}: {r.stderr.strip()}")
        text = report.read_text(encoding="utf-8").strip() if report.exists() else ""
        return json.loads(text) if text else []


class SecretsValidator:
    id = "V6"
    checkpoints = {"pre_merge"}

    def __init__(self, runner: GitleaksRunner | None = None):
        self.runner = runner

    def run(self, ctx: Context) -> list[Finding]:
        if ctx.repo_dir is None or not ctx.base or not ctx.head:
            raise ValueError("repo_dir, base e head sono necessari per cercare segreti")
        runner = self.runner or run_gitleaks  # risolto a ogni esecuzione (sostituibile nei test)
        return [
            Finding(rule="V6.secret", tier=2, always_block=True,
                    evidence=[f"{r['File']}:{r['StartLine']} {r['RuleID']}"])
            for r in runner(ctx.repo_dir, ctx.base, ctx.head)
        ]
