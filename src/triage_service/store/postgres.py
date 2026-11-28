"""Archivio su Postgres: SQL semplice, migrazioni in file `.sql`."""

from __future__ import annotations

from pathlib import Path

import psycopg
from psycopg.types.json import Jsonb

from triage.models import Assessment, Request, SizeStats, request_hash
from triage_service.outcomes import Outcome
from triage_service.store import STALE_PROCESSING_MINUTES, check_checkpoint

MIGRATIONS = Path(__file__).parent / "migrations"
_MIGRATION_LOCK = 72_210_001  # chiave dell'advisory lock: una sola migrazione per volta

_INSERT_ASSESSMENT = """
insert into assessments (assessment_id, story_key, checkpoint, pr, repo, tier, eligible, status,
                         policy_version, catalog_version, created_at, document)
values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""


class PostgresStore:
    def __init__(self, dsn: str):
        self._dsn = dsn

    def _connect(self) -> psycopg.Connection:
        return psycopg.connect(self._dsn)

    def apply_migrations(self) -> None:
        with self._connect() as conn:
            conn.execute("create table if not exists schema_migrations "
                         "(name text primary key, applied_at timestamptz not null default now())")
            conn.commit()
            for path in sorted(MIGRATIONS.glob("*.sql")):
                with conn.transaction():
                    conn.execute("select pg_advisory_xact_lock(%s)", (_MIGRATION_LOCK,))
                    done = conn.execute("select 1 from schema_migrations where name = %s",
                                        (path.name,)).fetchone()
                    if done:
                        continue
                    conn.execute(path.read_text(encoding="utf-8"))
                    conn.execute("insert into schema_migrations (name) values (%s)", (path.name,))

    @staticmethod
    def _insert_assessment(conn: psycopg.Connection, a: Assessment) -> None:
        conn.execute(_INSERT_ASSESSMENT, (
            a.assessment_id, a.story_key, a.checkpoint, a.pr, a.repo, a.tier, a.eligible,
            a.status, a.policy_version, a.catalog_version, a.created_at,
            Jsonb(a.model_dump(mode="json")),
        ))

    def save_intake(self, request: Request, assessment: Assessment) -> None:
        check_checkpoint(assessment, "intake")
        with self._connect() as conn:
            self._insert_assessment(conn, assessment)
            conn.execute(
                "insert into requests (assessment_id, story_key, tracker, task_id, request_hash, "
                "snapshot, created_at) values (%s, %s, %s, %s, %s, %s, %s)",
                (assessment.assessment_id, assessment.story_key, request.source.tracker,
                 request.source.task_id, request_hash(request),
                 Jsonb(request.model_dump(mode="json")), assessment.created_at),
            )

    def latest_intake(self, story_key: str) -> tuple[Assessment, Request] | None:
        with self._connect() as conn:
            row = conn.execute(
                "select a.document, r.snapshot from assessments a "
                "join requests r on r.assessment_id = a.assessment_id "
                "where a.story_key = %s and a.checkpoint = 'intake' "
                "order by a.created_at desc limit 1",
                (story_key,),
            ).fetchone()
        if row is None:
            return None
        return Assessment.model_validate(row[0]), Request.model_validate(row[1])

    def save_pre_merge(self, assessment: Assessment) -> None:
        check_checkpoint(assessment, "pre_merge")
        with self._connect() as conn:
            self._insert_assessment(conn, assessment)

    def latest_pre_merge(self, repo: str, pr: str) -> Assessment | None:
        with self._connect() as conn:
            row = conn.execute(
                "select document from assessments where repo = %s and pr = %s "
                "and checkpoint = 'pre_merge' order by created_at desc limit 1",
                (repo, pr),
            ).fetchone()
        return Assessment.model_validate(row[0]) if row else None

    def save_outcome(self, outcome: Outcome) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "insert into outcomes (repo, pr, story_key, kind, actor, reason, details, "
                "occurred_at) values (%s, %s, %s, %s, %s, %s, %s, %s) "
                "on conflict (repo, pr, kind, coalesce(actor, ''), occurred_at) do nothing "
                "returning id",
                (outcome.repo, outcome.pr, outcome.story_key, outcome.kind, outcome.actor,
                 outcome.reason, Jsonb(outcome.details), outcome.occurred_at),
            ).fetchone()
        return row is not None

    def size_history(self, story_key: str, *, exclude_pr: str | None = None) -> list[SizeStats]:
        sql = ("select distinct on (pr) document->'size' from assessments "
               "where story_key = %s and checkpoint = 'pre_merge' "
               "and jsonb_typeof(document->'size') = 'object'")
        params: list = [story_key]
        if exclude_pr is not None:
            sql += " and pr is distinct from %s"
            params.append(exclude_pr)
        sql += " order by pr nulls last, created_at desc"
        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [SizeStats.model_validate(r[0]) for r in rows]

    def claim_event(self, key: str, *, tracker: str, task_id: str) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "insert into webhook_events (key, tracker, task_id, status, attempts, "
                "received_at, updated_at) values (%s, %s, %s, 'processing', 1, now(), now()) "
                "on conflict (key) do update set status = 'processing', "
                "attempts = webhook_events.attempts + 1, error = null, updated_at = now() "
                "where webhook_events.status = 'failed' "
                "or (webhook_events.status = 'processing' "
                "and webhook_events.updated_at < now() - make_interval(mins => %s)) "
                "returning key",
                (key, tracker, task_id, STALE_PROCESSING_MINUTES),
            ).fetchone()
        return row is not None

    def complete_event(self, key: str) -> None:
        with self._connect() as conn:
            conn.execute("update webhook_events set status = 'processed', updated_at = now() "
                         "where key = %s", (key,))

    def fail_event(self, key: str, error: str) -> None:
        with self._connect() as conn:
            conn.execute("update webhook_events set status = 'failed', error = %s, "
                         "updated_at = now() where key = %s", (error, key))
