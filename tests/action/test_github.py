import json

import pytest

from triage_action.github import GitHubClient, GitHubError, write_summary

MARK = "<!-- triage:pre-merge -->"


def gh(h):
    return GitHubClient("https://api.github.com", "ghs_tok", "acme/shop-web", h)


def c(id_, body, type_="Bot", login="github-actions[bot]"):
    return {"id": id_, "body": body, "user": {"type": type_, "login": login}}


def test_upsert_comment_creates_when_missing(fake_http):
    fake_http.reply(200, [c(1, "ciao")])
    fake_http.reply(201, {})
    gh(fake_http).upsert_comment(7, MARK + "\nx")
    first, second = fake_http.calls
    assert first.method == "GET"
    assert first.url == "https://api.github.com/repos/acme/shop-web/issues/7/comments?per_page=100"
    assert first.headers["Authorization"] == "Bearer ghs_tok"
    assert first.headers["Accept"] == "application/vnd.github+json"
    assert first.headers["X-GitHub-Api-Version"] == "2022-11-28"
    assert second.method == "POST"
    assert second.url == "https://api.github.com/repos/acme/shop-web/issues/7/comments"
    assert json.loads(second.body) == {"body": MARK + "\nx"}


def test_upsert_comment_updates_bot_comment(fake_http):
    fake_http.reply(200, [c(1, "ciao"), c(42, MARK + "\nvecchio")])
    fake_http.reply(200, {})
    gh(fake_http).upsert_comment(7, MARK + "\nnuovo")
    assert fake_http.calls[1].method == "PATCH"
    assert fake_http.calls[1].url == "https://api.github.com/repos/acme/shop-web/issues/comments/42"


def test_upsert_comment_ignores_human_comment_with_marker(fake_http):
    fake_http.reply(200, [c(5, MARK, "User")])
    fake_http.reply(201, {})
    gh(fake_http).upsert_comment(7, MARK)
    assert [x.method for x in fake_http.calls] == ["GET", "POST"]


def test_upsert_comment_ignores_other_bot_comment_with_marker(fake_http):
    fake_http.reply(200, [c(5, MARK, login="altro-bot[bot]")])
    fake_http.reply(201, {})
    gh(fake_http).upsert_comment(7, MARK)
    assert [x.method for x in fake_http.calls] == ["GET", "POST"]


@pytest.mark.parametrize("nxt", [
    "https://evil.example.com/repos/acme/shop-web/issues/7/comments?page=2",
    "http://api.github.com/repos/acme/shop-web/issues/7/comments?page=2",
    "https://api.github.com.evil.example.com/x?page=2",
])
def test_pagination_to_foreign_origin_is_github_error(fake_http, nxt):
    fake_http.reply(200, [c(1, "x")], {"link": f'<{nxt}>; rel="next"'})
    with pytest.raises(GitHubError) as e:
        gh(fake_http).upsert_comment(7, MARK)
    assert len(fake_http.calls) == 1 and "ghs_tok" not in str(e.value)


def test_upsert_comment_follows_pagination(fake_http):
    nxt = "https://api.github.com/repositories/1/issues/7/comments?per_page=100&page=2"
    fake_http.reply(200, [c(1, "x")], {"link": f'<{nxt}>; rel="next", <{nxt}>; rel="last"'})
    fake_http.reply(200, [c(9, MARK)])
    fake_http.reply(200, {})
    gh(fake_http).upsert_comment(7, MARK)
    assert fake_http.calls[1].url == nxt
    assert fake_http.calls[2].method == "PATCH" and fake_http.calls[2].url.endswith("/comments/9")


def test_github_error_has_method_path_status_not_token(fake_http):
    fake_http.reply(403, {"message": "no"})
    with pytest.raises(GitHubError) as e:
        gh(fake_http).upsert_comment(7, MARK)
    s = str(e.value)
    assert "403" in s and "GET" in s and "/issues/7/comments" in s and "ghs_tok" not in s


def test_network_error_is_github_error_without_token(fake_http):
    from triage_action.http import HttpError
    fake_http.fail(HttpError("timeout"))
    with pytest.raises(GitHubError) as e:
        gh(fake_http).upsert_comment(7, MARK)
    assert "ghs_tok" not in str(e.value)


def test_write_summary_appends(tmp_path):
    p = tmp_path / "s.md"
    p.write_text("a\n")
    write_summary(str(p), "b\n")
    assert p.read_text() == "a\nb\n"


def test_write_summary_none_is_noop():
    write_summary(None, "x")
