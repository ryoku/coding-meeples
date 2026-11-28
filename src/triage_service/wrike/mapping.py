"""Da task Wrike a request canonica (spec §5.2b)."""

from __future__ import annotations

import json
import re
from datetime import datetime
from urllib.parse import parse_qs, urlparse

from triage.models import Finding, Request, SourceRef
from triage_service.tracker import MappingResult
from triage_service.tracker_config import TrackerConfig
from triage_service.wrike.client import WrikeMeta
from triage_service.wrike.description import parse_description

_NUMBER = re.compile(r"^\d+(?:[.,]\d+)?$")
_REQUIRED_SECTIONS = ("context", "expected_behavior", "acceptance_criteria")


def permalink_key(permalink: str) -> str:
    """`https://www.wrike.com/open.htm?id=123456` → `"123456"`."""
    values = parse_qs(urlparse(permalink).query).get("id")
    if not values or not values[0].strip():
        raise ValueError(f"permalink senza id: {permalink!r}")
    return values[0].strip()


def _custom_values(task: dict, meta: WrikeMeta) -> dict[str, str | None]:
    by_id = {f.get("id"): f.get("value") for f in task.get("customFields") or []}
    out: dict[str, str | None] = {}
    for key, field_id in meta.field_ids.items():
        value = by_id.get(field_id)
        value = None if value is None else str(value).strip()
        out[key] = value or None
    return out


def task_to_request(task: dict, cfg: TrackerConfig, meta: WrikeMeta, *,
                    fetched_at: datetime) -> MappingResult:
    errors: list[str] = []
    values = _custom_values(task, meta)

    estimate = None
    raw_estimate = values["estimate"]
    if raw_estimate is not None:
        if _NUMBER.match(raw_estimate):
            estimate = float(raw_estimate.replace(",", "."))
        else:
            errors.append(f"{cfg.fields.estimate}: valore illeggibile '{raw_estimate}'")

    labels: list[str] = []
    raw_labels = values["labels"]
    if raw_labels is not None:
        if raw_labels.startswith("["):
            try:
                parsed = json.loads(raw_labels)
                if not isinstance(parsed, list):
                    raise ValueError
                labels = [str(x) for x in parsed]
            except ValueError:  # fail-closed: un'etichetta di esclusione non deve sparire
                errors.append(f"{cfg.fields.labels}: valore illeggibile '{raw_labels}'")
        else:
            labels = [raw_labels]

    titles = cfg.sections.model_dump()
    parsed_desc = parse_description(task.get("description") or "", titles)
    sections = parsed_desc.sections

    def text(key: str) -> str | None:
        s = sections.get(key)
        return (s.text() or None) if s else None

    findings = [
        Finding(rule="V1.section.duplicate", eligible=False,
                evidence=[f"sezione duplicata: {titles[key]}"])
        for key in parsed_desc.duplicates if key in _REQUIRED_SECTIONS
    ]

    permalink = task["permalink"]
    request = Request(
        key=permalink_key(permalink),
        title=task["title"],
        component=values["component"],
        estimate=estimate,
        type=values["type"],
        context=text("context"),
        expected_behavior=text("expected_behavior"),
        acceptance_criteria=sections["acceptance_criteria"].items()
        if "acceptance_criteria" in sections else [],
        out_of_scope=text("out_of_scope"),
        references=[b.text for b in sections["references"].blocks]
        if "references" in sections else [],
        labels=labels,
        source=SourceRef(tracker="wrike", task_id=task["id"], url=permalink, fetched_at=fetched_at),
    )
    return MappingResult(request=request, findings=findings, errors=errors)
