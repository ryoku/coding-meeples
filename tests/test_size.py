from tests.helpers import cs, fc, finding, run_pm
from triage.models import SizeStats
from triage.validators.pre_merge import size_stats, size_tier


def test_lock_and_generated_files_ignored(policy):
    s = size_stats(
        cs(fc("package-lock.json", added=5000), fc("web/a.ts", added=10, deleted=2)),
        policy.pre_merge.size.ignore,
    )
    assert s == SizeStats(lines=12, files=1, top_dirs=["web"])


def test_binary_counts_as_file_with_zero_lines(policy):
    s = size_stats(cs(fc("web/img.png", added=None, deleted=None)), policy.pre_merge.size.ignore)
    assert s.lines == 0 and s.files == 1


def test_thresholds_are_strict(policy):
    sp = policy.pre_merge.size
    assert size_tier(SizeStats(lines=300, files=1, top_dirs=["a"]), sp) == 0
    assert size_tier(SizeStats(lines=301, files=1, top_dirs=["a"]), sp) == 1
    assert size_tier(SizeStats(lines=10, files=26, top_dirs=["a"]), sp) == 2
    assert size_tier(SizeStats(lines=10, files=1, top_dirs=["a", "b", "c"]), sp) == 1


def test_v4_always_reports_and_sets_ctx_size(pre_ctx):
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts", added=10))))
    assert finding(a, "V4.size").tier == 0 and a.size.lines == 10


def test_story_aggregate_raises_tier(pre_ctx):
    hist = [SizeStats(lines=290, files=3, top_dirs=["apps"])]
    a = run_pm(pre_ctx(cs(fc("apps/storefront/a.ts", added=20)), story_history=hist))
    assert finding(a, "V4.size").tier == 0
    assert finding(a, "V4.story_size").tier == 1 and a.tier == 1
