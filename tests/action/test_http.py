import socket
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from triage_action.http import HttpError, urllib_http


class _Server:
    """Server HTTP locale in un thread: registra gli header di ogni richiesta ricevuta."""

    def __init__(self, respond):
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - nome imposto da BaseHTTPRequestHandler
                outer.requests.append(dict(self.headers))
                respond(self)

            def log_message(self, *_):
                pass

        self._httpd = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._httpd.server_port}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self._httpd.shutdown()
        self._httpd.server_close()


@pytest.fixture
def server():
    started = []

    def start(respond):
        s = _Server(respond)
        started.append(s)
        return s

    yield start
    for s in started:
        s.close()


def test_urllib_http_redirect_is_not_followed(server):
    def ok(h):
        h.send_response(200)
        h.end_headers()

    other = server(ok)

    def redirect(h):
        h.send_response(302)
        h.send_header("Location", other.url + "/presa")
        h.end_headers()

    first = server(redirect)
    status, headers, _ = urllib_http("GET", first.url + "/x", {"Authorization": "Bearer tok"}, None)
    assert status == 302 and headers["location"] == other.url + "/presa"
    assert first.requests[0]["Authorization"] == "Bearer tok"
    assert other.requests == []


@pytest.mark.parametrize("url", ["triage.example.com/api", "", "http://[::1"])
def test_urllib_http_invalid_url_is_http_error(url):
    with pytest.raises(HttpError) as e:
        urllib_http("GET", url, {"Authorization": "Bearer tok"}, None)
    assert "tok" not in str(e.value)


def test_urllib_http_bad_status_line_is_http_error():
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)

    def garbage():
        conn, _ = listener.accept()
        with conn:
            conn.recv(4096)
            conn.sendall(b"NON-HTTP risposta\r\n\r\n")

    thread = threading.Thread(target=garbage, daemon=True)
    thread.start()
    try:
        with pytest.raises(HttpError) as e:
            urllib_http("GET", f"http://127.0.0.1:{listener.getsockname()[1]}/", {}, None)
    finally:
        thread.join(timeout=5)
        listener.close()
    assert "GET fallita" in str(e.value)
