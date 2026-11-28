"""Trasporto HTTP minimale con la sola libreria standard."""
import urllib.error
import urllib.request
from collections.abc import Callable

# (metodo, URL, header, corpo) -> (status, header di risposta in minuscolo, corpo)
HttpFn = Callable[[str, str, dict[str, str], bytes | None],
                  tuple[int, dict[str, str], bytes]]

TIMEOUT_SECONDS = 20


class HttpError(Exception):
    """Errore di rete o timeout; il messaggio non contiene header."""


def urllib_http(method: str, url: str, headers: dict[str, str],
                body: bytes | None) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as resp:
            return resp.status, _lower(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        with err:
            return err.code, _lower(err.headers), err.read()
    except (urllib.error.URLError, OSError) as err:
        raise HttpError(f"{method} fallita: {type(err).__name__}") from None


def _lower(headers) -> dict[str, str]:
    return {k.lower(): v for k, v in headers.items()}
