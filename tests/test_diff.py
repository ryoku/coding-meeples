import pytest

from triage.diff import GitError, normalize_path, read_changeset


def test_added_modified_deleted(git_repo):
    git_repo.write("a.txt", "1\n")
    git_repo.write("b.txt", "x\n")
    base = git_repo.commit("base")
    git_repo.write("a.txt", "1\n2\n")
    git_repo.rm("b.txt")
    git_repo.write("c.txt", "new\n")
    head = git_repo.commit("head")
    cs = read_changeset(git_repo.root, base, head)
    by = {f.path: f for f in cs.files}
    assert by["a.txt"].status == "M" and by["a.txt"].added == 1 and by["a.txt"].added_lines == ("2",)
    assert by["b.txt"].status == "D" and by["c.txt"].status == "A"


def test_rename_keeps_old_path(git_repo):
    git_repo.write("src/x.ts", "export const a = 1\n" * 20)
    base = git_repo.commit("b")
    git_repo.mv("src/x.ts", "src/auth/x.ts")
    head = git_repo.commit("h")
    (f,) = read_changeset(git_repo.root, base, head).files
    assert f.status == "R" and f.path == "src/auth/x.ts" and f.old_path == "src/x.ts"


def test_binary_file_has_no_line_counts(git_repo):
    git_repo.write("a.txt", "a\n")
    base = git_repo.commit("b")
    git_repo.write_bytes("img.png", b"\x89PNG\x00\x01\x02")
    head = git_repo.commit("h")
    (f,) = read_changeset(git_repo.root, base, head).files
    assert f.added is None and f.deleted is None


def test_paths_with_spaces_and_unicode(git_repo):
    git_repo.write("a.txt", "a\n")
    base = git_repo.commit("b")
    git_repo.write("docs/più spazi/é.md", "x\n")
    head = git_repo.commit("h")
    assert read_changeset(git_repo.root, base, head).paths() == {"docs/più spazi/é.md"}


def test_unknown_ref_raises(git_repo):
    git_repo.write("a.txt", "a\n")
    git_repo.commit("b")
    with pytest.raises(GitError):
        read_changeset(git_repo.root, "nope", "HEAD")


@pytest.mark.parametrize(
    "raw,expected", [("./a/b", "a/b"), ("/a/./b", "a/b"), ("a/x/../b", "a/b"), ("a\\b", "a/b")]
)
def test_normalize_path(raw, expected):
    assert normalize_path(raw) == expected
