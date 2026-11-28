import pytest

from triage_action.linking import linked_stories


@pytest.mark.parametrize("body,branch,expected", [
    ("Wrike: https://www.wrike.com/open.htm?id=123456", "main", ["123456"]),
    ("vedi https://app-eu.wrike.com/open.htm?id=42&x=1", "x", ["42"]),
    ("wrike: 77", "x", ["77"]),
    ("Wrike: 1\nWrike: 2\nWrike: 1", "feature/wrike-9", ["1", "2"]),
    ("", "feature/wrike-123456-data", ["123456"]),
    ("niente", "feature/mywrike-1", []),
    ("niente", "wrike-1/x_wrike-2", ["1", "2"]),
])
def test_linked_stories(body, branch, expected):
    assert linked_stories(body, branch) == expected


def test_linked_stories_null_body_uses_branch():
    assert linked_stories(None, "WRIKE-5_fix") == ["5"]
