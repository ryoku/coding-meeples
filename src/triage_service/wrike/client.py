"""Client HTTP dell'API Wrike v4 e risoluzione di nomi di campi e stati in id."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass

import httpx

from triage.config import ConfigError
from triage_service.tracker_config import TrackerConfig

log = logging.getLogger(__name__)


class WrikeError(RuntimeError):
    """Chiamata all'API Wrike fallita. Il messaggio non contiene mai il token."""


class WrikeClient:
    def __init__(self, token: str, base_url: str, *, transport: httpx.BaseTransport | None = None,
                 timeout: float = 10.0):
        self._http = httpx.Client(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"bearer {token}"},
            transport=transport,
            timeout=timeout,
        )

    def _call(self, method: str, path: str, *, data: dict | None = None) -> list:
        try:
            resp = self._http.request(method, path, data=data)
        except httpx.HTTPError as e:
            raise WrikeError(f"{method} {path}: errore di rete ({type(e).__name__})") from None
        if not resp.is_success:
            raise WrikeError(f"{method} {path}: HTTP {resp.status_code}")
        try:
            payload = resp.json()
            items = payload["data"]
        except (ValueError, KeyError, TypeError):
            raise WrikeError(f"{method} {path}: risposta non valida (HTTP {resp.status_code})") from None
        if not isinstance(items, list):
            raise WrikeError(f"{method} {path}: risposta non valida (data non è una lista)")
        return items

    def _first(self, method: str, path: str, *, data: dict | None = None) -> dict:
        items = self._call(method, path, data=data)
        if not items or not isinstance(items[0], dict):
            raise WrikeError(f"{method} {path}: risposta vuota")
        return items[0]

    def get_task(self, task_id: str) -> dict:
        return self._first("GET", f"/tasks/{task_id}")

    def custom_fields(self) -> list[dict]:
        return self._call("GET", "/customfields")

    def workflows(self) -> list[dict]:
        """Workflow dell'account. Non comprende quelli creati a livello di spazio."""
        return self._call("GET", "/workflows")

    def space_workflows(self) -> tuple[list[dict], int]:
        """Workflow di tutti gli spazi visibili al token, più il numero di spazi
        i cui workflow non si sono potuti leggere (saltati)."""
        found: list[dict] = []
        skipped = 0
        for space in self._call("GET", "/spaces"):
            if not (isinstance(space, dict) and space.get("id")):
                continue
            try:
                found.extend(self._call("GET", f"/spaces/{space['id']}/workflows"))
            except WrikeError as e:
                skipped += 1
                log.warning("workflow dello spazio %s non leggibili: %s", space["id"], e)
        return found, skipped

    def add_comment(self, task_id: str, html: str) -> None:
        self._call("POST", f"/tasks/{task_id}/comments", data={"text": html})

    def update_task(self, task_id: str, *, custom_status_id: str,
                    custom_fields: dict[str, str]) -> None:
        fields = [{"id": k, "value": v} for k, v in custom_fields.items()]
        self._call("PUT", f"/tasks/{task_id}",
                   data={"customStatus": custom_status_id, "customFields": json.dumps(fields)})

    def create_webhook(self, folder_id: str, hook_url: str, secret: str) -> str:
        hook = self._first("POST", f"/folders/{folder_id}/webhooks",
                           data={"hookUrl": hook_url, "secret": secret})
        if "id" not in hook:
            raise WrikeError(f"POST /folders/{folder_id}/webhooks: risposta senza id")
        return hook["id"]


@dataclass(frozen=True)
class WrikeMeta:
    field_ids: dict[str, str]    # chiave di TrackerFields → id del campo custom
    status_ids: dict[str, str]   # chiave di TrackerStatuses → id dello stato custom


def _resolve_statuses(workflows: list[dict], cfg: TrackerConfig) -> tuple[dict[str, str], list[str]]:
    problems: list[str] = []
    if cfg.workflow is not None:
        workflows = [w for w in workflows if w.get("name") == cfg.workflow]
        if not workflows:
            return {}, [f"workflow '{cfg.workflow}' non trovato"]
        if len(workflows) > 1:
            return {}, [f"workflow '{cfg.workflow}' presente {len(workflows)} volte "
                        "(account o spazi diversi): rinominarlo per renderlo univoco"]
    status_ids: dict[str, str] = {}
    for key, name in cfg.statuses.model_dump().items():
        found = [s["id"] for w in workflows for s in w.get("customStatuses", [])
                 if s.get("name") == name]
        if not found:
            problems.append(f"stato '{name}' non trovato")
        elif len(found) > 1:
            problems.append(f"stato '{name}' ambiguo: presente in più workflow, impostare 'workflow'")
        else:
            status_ids[key] = found[0]
    return status_ids, problems


def resolve_meta(client: WrikeClient, cfg: TrackerConfig) -> WrikeMeta:
    problems: list[str] = []

    by_title = {f.get("title"): f.get("id") for f in client.custom_fields()}
    field_ids: dict[str, str] = {}
    for key, title in cfg.fields.model_dump().items():
        if by_title.get(title):
            field_ids[key] = by_title[title]
        else:
            problems.append(f"campo '{title}' non trovato")

    workflows = client.workflows()
    status_ids, status_problems = _resolve_statuses(workflows, cfg)
    if status_problems:  # i workflow degli spazi solo se quelli dell'account non bastano
        extra, skipped = client.space_workflows()
        seen = {w.get("id") for w in workflows}
        for w in extra:
            if w.get("id") not in seen:
                seen.add(w.get("id"))
                workflows.append(w)
        status_ids, status_problems = _resolve_statuses(workflows, cfg)
        if status_problems and skipped:
            status_problems.append(f"workflow di {skipped} spazi non leggibili dal token")
    problems.extend(status_problems)

    if problems:
        raise ConfigError("mappatura Wrike: " + "; ".join(problems))
    return WrikeMeta(field_ids=field_ids, status_ids=status_ids)
