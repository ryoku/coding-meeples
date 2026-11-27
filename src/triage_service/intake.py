"""Casi d'uso di P1: valutazione di intake, deduplica degli eventi, scheda corrente."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from triage.engine import Context, assess
from triage.models import Assessment, request_hash
from triage.validators.intake import intake_validators, tier_floor_for
from triage_service.config_source import ConfigSource
from triage_service.store import Store
from triage_service.tracker import TrackerAdapter, TriggerEvent


def run_intake(task_id: str, *, tracker: TrackerAdapter, config: ConfigSource, store: Store,
               now: datetime | None = None) -> Assessment:
    """Valuta la task, salva scheda e istantanea, scrive l'esito sul tracker.

    Errori di configurazione o di lettura si propagano: senza task non c'è nulla da scrivere.
    """
    cfg = config.current()
    m = tracker.fetch(task_id)
    ctx = Context(
        checkpoint="intake", catalog=cfg.catalog, policy=cfg.policy, story_key=m.request.key,
        request=m.request, tier_floor=tier_floor_for(m.request, cfg.catalog, cfg.policy),
    )
    a = assess(ctx, intake_validators(), findings=m.findings, errors=m.errors,
               policy_version=cfg.version, catalog_version=cfg.version, now=now)
    store.save_intake(m.request, a)
    tracker.publish(task_id, a)
    return a


def handle_trigger(event: TriggerEvent, *, tracker: TrackerAdapter, config: ConfigSource,
                   store: Store) -> Assessment | None:
    """`None` se l'evento è già stato processato (o è in corso altrove)."""
    if not store.claim_event(event.key, tracker=tracker.name, task_id=event.task_id):
        return None
    try:
        a = run_intake(event.task_id, tracker=tracker, config=config, store=store)
    except Exception as e:
        store.fail_event(event.key, f"{type(e).__name__}: {e}")
        raise
    store.complete_event(event.key)
    return a


@dataclass
class IntakeView:
    assessment: Assessment | None
    current_request_hash: str | None


def current_intake(story_key: str, *, tracker: TrackerAdapter, store: Store) -> IntakeView:
    """Ultima scheda P1 e versione attuale della request, riletta dal tracker."""
    found = store.latest_intake(story_key)
    if found is None:
        return IntakeView(None, None)
    assessment, request = found
    current = tracker.fetch(request.source.task_id)
    return IntakeView(assessment, request_hash(current.request))
