"""Client minimale dell'API REST di GitHub."""
import json
import re

from triage_action.http import HttpError, HttpFn, urllib_http

MARKER = "<!-- triage:pre-merge -->"
BOT_LOGIN = "github-actions[bot]"  # autore dei commenti pubblicati con GITHUB_TOKEN
_NEXT = re.compile(r'<([^>]*)>\s*;\s*rel="next"')


class GitHubError(Exception):
    """Errore dell'API GitHub (mai il token nel messaggio)."""


class GitHubClient:
    def __init__(self, api_url: str, token: str, repo: str, http: HttpFn = urllib_http):
        self._api = api_url.rstrip("/")
        self._token = token
        self._repo = repo
        self._http = http

    def __repr__(self) -> str:
        return f"GitHubClient({self._api!r}, {self._repo!r})"

    def upsert_comment(self, pr_number: int, body: str) -> None:
        base = f"/repos/{self._repo}/issues"
        existing = self._find_bot_comment(f"{base}/{pr_number}/comments")
        if existing is None:
            self._call("POST", f"{base}/{pr_number}/comments", {"body": body})
        else:
            self._call("PATCH", f"{base}/comments/{existing}", {"body": body})

    def _find_bot_comment(self, path: str) -> int | None:
        url: str | None = f"{self._api}{path}?per_page=100"
        while url:
            _, headers, data = self._call("GET", url)
            for comment in data:
                user = comment.get("user") or {}
                if MARKER in (comment.get("body") or "") and user.get("type") == "Bot" \
                        and user.get("login") == BOT_LOGIN:
                    return comment["id"]
            match = _NEXT.search(headers.get("link", ""))
            url = match.group(1) if match else None
        return None

    def _call(self, method: str, path_or_url: str, payload: dict | None = None):
        url = path_or_url if path_or_url.startswith("http") else self._api + path_or_url
        if not url.startswith(self._api + "/"):  # il token va solo all'API configurata
            raise GitHubError(f"{method}: URL fuori dall'API {self._api}")
        path = re.sub(r"^https?://[^/]+", "", url).split("?")[0]
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        try:
            status, resp_headers, raw = self._http(method, url, headers, body)
        except HttpError as err:
            raise GitHubError(f"{method} {path}: {err}") from None
        if not 200 <= status < 300:
            raise GitHubError(f"{method} {path}: status {status}")
        try:
            return status, resp_headers, json.loads(raw) if raw else None
        except ValueError:
            raise GitHubError(f"{method} {path}: JSON non valido") from None


def write_summary(path: str | None, markdown: str) -> None:
    if path is None:
        return
    with open(path, "a", encoding="utf-8") as f:
        f.write(markdown)
