"""App HTTP: webhook del tracker e API delle schede per l'Action. Solo trasporto."""

from __future__ import annotations

import logging
from collections.abc import Mapping

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from triage.models import Assessment
from triage_service.auth import caller_repo
from triage_service.config_source import ConfigSource
from triage_service.intake import current_intake, handle_trigger
from triage_service.outcomes import Outcome
from triage_service.store import Store
from triage_service.tracker import InvalidWebhook, TrackerAdapter, TrackerError

log = logging.getLogger("triage_service")


def _error(status: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": message})


REPO_FORBIDDEN = "repository non consentito per questo token"


class _Unauthorized(Exception):
    pass


def create_app(*, config: ConfigSource, store: Store, tracker: TrackerAdapter,
               api_tokens: Mapping[str, str]) -> FastAPI:
    app = FastAPI(title="triage-service", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.api_tokens = dict(api_tokens)

    @app.exception_handler(_Unauthorized)
    def _unauthorized(_request, _exc):
        return _error(401, "non autorizzato")

    def repo_of_caller(request: Request) -> str:
        repo = caller_repo(request.headers.get("authorization"), request.app.state.api_tokens)
        if repo is None:
            raise _Unauthorized()
        return repo

    def _repo_allowed(target: str, caller: str) -> bool:
        """Il token autorizza solo il proprio repository, purché presente nel catalogo."""
        known = {c.repo for c in config.current().catalog.components.values()}
        return target == caller and target in known

    @app.post("/webhooks/tracker")
    async def webhook(request: Request):
        body = await request.body()
        headers = dict(request.headers)
        return await _run_sync(lambda: _webhook(headers, body))

    def _webhook(headers: dict, body: bytes) -> JSONResponse:
        try:
            result = tracker.handle_webhook(headers, body)
        except InvalidWebhook:
            return _error(401, "webhook non valido")
        except Exception as e:
            log.error("webhook: %s", type(e).__name__)
            return _error(500, "errore interno")
        processed, failed = 0, False
        for event in result.events:
            try:
                if handle_trigger(event, tracker=tracker, config=config, store=store) is not None:
                    processed += 1
            except Exception as e:  # l'evento è già segnato failed; gli altri proseguono
                failed = True
                log.error("evento %s: %s", event.key, type(e).__name__)
        if failed:
            return JSONResponse(status_code=500, content={"processed": processed},
                                headers=result.response_headers)
        return JSONResponse(content={"processed": processed}, headers=result.response_headers)

    @app.get("/healthz")
    def healthz():
        try:
            version = config.current().version
        except Exception as e:
            return JSONResponse(status_code=503, content={"status": "error", "error": str(e)})
        return {"status": "ok", "config_version": version}

    @app.get("/api/v1/config")
    def get_config(_repo: str = Depends(repo_of_caller)):
        cfg = config.current()
        return {"version": cfg.version, "catalog": cfg.catalog_raw, "policy": cfg.policy_raw}

    @app.get("/api/v1/stories/{story_key}/intake")
    def get_intake(story_key: str, _repo: str = Depends(repo_of_caller)):
        try:
            view = current_intake(story_key, tracker=tracker, store=store)
        except TrackerError as e:
            log.error("intake %s: %s", story_key, e)
            return _error(502, "tracker non raggiungibile")
        return {
            "assessment": view.assessment.model_dump(mode="json") if view.assessment else None,
            "current_request_hash": view.current_request_hash,
        }

    @app.get("/api/v1/stories/{story_key}/size-history")
    def get_size_history(story_key: str, exclude_pr: str | None = None,
                         _repo: str = Depends(repo_of_caller)):
        return [s.model_dump(mode="json") for s in store.size_history(story_key, exclude_pr=exclude_pr)]

    @app.post("/api/v1/assessments", status_code=201)
    def post_assessment(assessment: Assessment, repo: str = Depends(repo_of_caller)):
        if assessment.checkpoint != "pre_merge":
            return _error(422, "attesa una scheda pre_merge")
        if not _repo_allowed(assessment.repo, repo):
            return _error(403, REPO_FORBIDDEN)
        store.save_pre_merge(assessment)
        return {"assessment_id": assessment.assessment_id}

    @app.post("/api/v1/outcomes")
    def post_outcome(outcome: Outcome, repo: str = Depends(repo_of_caller)):
        if not _repo_allowed(outcome.repo, repo):
            return _error(403, REPO_FORBIDDEN)
        latest = store.latest_pre_merge(outcome.repo, outcome.pr)
        if latest is not None:
            outcome.details = {**outcome.details, "latest_tier": latest.tier,
                               "latest_assessment_id": latest.assessment_id}
        if store.save_outcome(outcome):
            return JSONResponse(status_code=201, content={"recorded": True})
        return {"recorded": False}

    return app


async def _run_sync(fn):
    from starlette.concurrency import run_in_threadpool

    return await run_in_threadpool(fn)
