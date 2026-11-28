"""Client del servizio di triage."""
import json
from urllib.parse import quote, urlsplit

from triage_action.http import HttpError, HttpFn, urllib_http


class ServiceUnavailable(Exception):
    """Servizio non raggiungibile o risposta inattesa (mai il token nel messaggio)."""


class ServiceClient:
    def __init__(self, base_url: str, token: str, http: HttpFn = urllib_http):
        self._base = base_url.rstrip("/")
        self._token = token
        self._http = http

    def __repr__(self) -> str:
        return f"ServiceClient({self._base!r})"

    def config(self) -> dict:
        return self._json("GET", "/api/v1/config", ok=(200,))

    def intake(self, story_key: str) -> dict:
        return self._json("GET", f"/api/v1/stories/{quote(story_key, safe='')}/intake", ok=(200,))

    def size_history(self, story_key: str, exclude_pr: str) -> list[dict]:
        path = (f"/api/v1/stories/{quote(story_key, safe='')}/size-history"
                f"?exclude_pr={quote(exclude_pr, safe='')}")
        return self._json("GET", path, ok=(200,))

    def post_assessment(self, assessment: dict) -> None:
        self._request("POST", "/api/v1/assessments", assessment, ok=(201,))

    def post_outcome(self, outcome: dict) -> bool:
        status, data = self._request("POST", "/api/v1/outcomes", outcome, ok=(200, 201))
        if status == 201:
            return True
        if isinstance(data, dict) and data.get("recorded") is False:
            return False
        raise ServiceUnavailable("POST /api/v1/outcomes: risposta 200 inattesa")

    def _json(self, method: str, path: str, ok: tuple[int, ...]):
        return self._request(method, path, None, ok)[1]

    def _request(self, method: str, path: str, payload: dict | None, ok: tuple[int, ...]):
        headers = {"Authorization": f"Bearer {self._token}", "Accept": "application/json"}
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        label = f"{method} {urlsplit(path).path}"
        try:
            status, _, raw = self._http(method, self._base + path, headers, body)
        except HttpError as err:
            raise ServiceUnavailable(f"{label}: {err}") from None
        if status not in ok:
            raise ServiceUnavailable(f"{label}: status {status}")
        try:
            return status, json.loads(raw) if raw else None
        except ValueError:
            raise ServiceUnavailable(f"{label}: JSON non valido") from None
