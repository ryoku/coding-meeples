"""Adapter Wrike: webhook firmato, lettura della task, scrittura dell'esito.

Firma (documentazione Wrike, "Secure Webhooks"): ogni richiesta porta
`X-Hook-Signature = hmac_sha256(secret, corpo)`; l'handshake porta anche la sfida
`X-Hook-Secret`, a cui si risponde con `X-Hook-Secret = hmac_sha256(secret, sfida)`.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
from collections.abc import Callable, Mapping
from datetime import datetime, timezone
from html import escape

from triage.models import Assessment
from triage_service.tracker import (InvalidWebhook, MappingResult, TrackerError, TriggerEvent,
                                    WebhookResult)
from triage_service.tracker_config import TrackerConfig
from triage_service.wrike.client import WrikeClient, WrikeError, WrikeMeta, resolve_meta
from triage_service.wrike.mapping import task_to_request

_HANDSHAKE = "WebHook secret verification"
_MAX_CHALLENGE = 100


def _hmac_hex(secret: str, value: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), value, hashlib.sha256).hexdigest()


def render_comment(assessment: Assessment, cfg: TrackerConfig) -> str:
    """Commento HTML con esito e motivi. Ogni testo dinamico passa da `html.escape`."""
    status = getattr(cfg.statuses, assessment.status) if assessment.status else "—"
    parts = [
        f"<p><b>Esito triage:</b> {escape(status)}</p>",
        f"<p>Tier triage: {escape(str(assessment.tier_floor))}</p>",
    ]
    ordered = sorted(assessment.findings, key=lambda f: f.eligible)  # prima i bloccanti
    reasons = [f"{f.rule}: {e}" for f in ordered for e in (f.evidence or [""])]
    if reasons:
        parts.append("<p>Motivi:</p><ul>" + "".join(
            f"<li>{escape(r.rstrip(': '))}</li>" for r in reasons) + "</ul>")
    if assessment.errors:
        parts.append("<p>Errori:</p><ul>" + "".join(
            f"<li>{escape(e)}</li>" for e in assessment.errors) + "</ul>")
    parts.append(f"<p>valutazione {escape(assessment.assessment_id)} · "
                 f"{escape(assessment.policy_version)} · modalità {escape(assessment.mode)}</p>")
    return "".join(parts)


class WrikeAdapter:
    name = "wrike"

    def __init__(self, client: WrikeClient, tracker_config: Callable[[], TrackerConfig], secret: str):
        self._client = client
        self._tracker_config = tracker_config
        self._secret = secret
        self._lock = threading.Lock()
        self._meta_for: TrackerConfig | None = None
        self._meta: WrikeMeta | None = None

    def _resolved(self) -> tuple[TrackerConfig, WrikeMeta]:
        cfg = self._tracker_config()
        with self._lock:
            if self._meta is None or self._meta_for is not cfg:
                try:
                    self._meta = resolve_meta(self._client, cfg)
                except WrikeError as e:
                    raise TrackerError(str(e)) from None
                self._meta_for = cfg
            return cfg, self._meta

    def _verify(self, headers: Mapping[str, str], body: bytes) -> None:
        signature = headers.get("x-hook-signature", "")
        if not signature or not hmac.compare_digest(signature, _hmac_hex(self._secret, body)):
            raise InvalidWebhook("firma del webhook non valida")

    def handle_webhook(self, headers: Mapping[str, str], body: bytes) -> WebhookResult:
        headers = {k.lower(): v for k, v in headers.items()}
        self._verify(headers, body)
        try:
            payload = json.loads(body)
        except ValueError:
            raise InvalidWebhook("corpo del webhook non è JSON") from None

        if isinstance(payload, dict) and payload.get("requestType") == _HANDSHAKE:
            challenge = headers.get("x-hook-secret", "")
            if not challenge or len(challenge) > _MAX_CHALLENGE or not challenge.isalnum():
                raise InvalidWebhook("sfida dell'handshake non valida")
            return WebhookResult(events=[], response_headers={
                "X-Hook-Secret": _hmac_hex(self._secret, challenge.encode("utf-8"))})

        events = payload if isinstance(payload, list) else [payload]
        _, meta = self._resolved()
        trigger = meta.status_ids["trigger"]
        out: list[TriggerEvent] = []
        for ev in events:
            if not isinstance(ev, dict) or ev.get("eventType") != "TaskStatusChanged":
                continue
            if ev.get("customStatusId") != trigger or not ev.get("taskId"):
                continue
            # senza lastUpdatedDate la chiave usa l'hash dell'evento: mai una chiave fissa per task,
            # che deduplicherebbe per sempre i trigger successivi
            when = ev.get("lastUpdatedDate") or "sha256-" + hashlib.sha256(
                json.dumps(ev, sort_keys=True).encode("utf-8")).hexdigest()
            out.append(TriggerEvent(
                key=f"wrike:{ev['taskId']}:{ev['customStatusId']}:{when}",
                task_id=str(ev["taskId"]),
            ))
        return WebhookResult(events=out)

    def fetch(self, task_id: str, *, now: datetime | None = None) -> MappingResult:
        cfg, meta = self._resolved()
        try:
            task = self._client.get_task(task_id)
        except WrikeError as e:
            raise TrackerError(str(e)) from None
        return task_to_request(task, cfg, meta, fetched_at=now or datetime.now(timezone.utc))

    def publish(self, task_id: str, assessment: Assessment) -> None:
        if assessment.status is None:
            raise ValueError("solo le schede di intake hanno un esito da pubblicare")
        cfg, meta = self._resolved()
        try:
            self._client.update_task(
                task_id,
                custom_status_id=meta.status_ids[assessment.status],
                custom_fields={meta.field_ids["tier"]: str(assessment.tier_floor)},
            )
            self._client.add_comment(task_id, render_comment(assessment, cfg))
        except WrikeError as e:
            raise TrackerError(str(e)) from None
