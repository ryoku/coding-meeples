"""Trasporto HTTP minimale con la sola libreria standard."""
import http.client
import urllib.error
import urllib.request
from collections.abc import Callable

# (metodo, URL, header, corpo) -> (status, header di risposta in minuscolo, corpo)
HttpFn = Callable[[str, str, dict[str, str], bytes | None],
                  tuple[int, dict[str, str], bytes]]

TIMEOUT_SECONDS = 20


class HttpError(Exception):
    """Errore di rete o timeout; il messaggio non contiene header."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Un 3xx torna come status: seguirlo porterebbe il token Authorization su un altro host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


# HTTPException: risposta malformata (BadStatusLine, IncompleteRead...); ValueError: URL non valido
_FAILURES = (urllib.error.URLError, OSError, http.client.HTTPException, ValueError)


def urllib_http(method: str, url: str, headers: dict[str, str],
                body: bytes | None) -> tuple[int, dict[str, str], bytes]:
    try:
        return _send(method, url, headers, body)
    except _FAILURES as err:
        raise HttpError(f"{method} fallita: {type(err).__name__}") from None


def _send(method: str, url: str, headers: dict[str, str],
          body: bytes | None) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with _OPENER.open(request, timeout=TIMEOUT_SECONDS) as resp:
            return resp.status, _lower(resp.headers), resp.read()
    except urllib.error.HTTPError as err:  # status non 2xx: la risposta arriva al chiamante
        with err:
            return err.code, _lower(err.headers), err.read()


def _lower(headers) -> dict[str, str]:
    return {k.lower(): v for k, v in headers.items()}
