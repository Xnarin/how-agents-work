import sqlglot
from sqlglot.diff import Keep, diff

def test_diff_applies_high_t_threshold_at_five_leaves():
    # 5 leaves on each side, 3 common (0.60 similarity): with t=0.75, >4 uses 0.75 so Select does NOT match;
    # mutant (>5) falls back to 0.4 so Select falsely matches as Keep!
    src = sqlglot.parse_one("SELECT a, b, c, d, e")
    tgt = sqlglot.parse_one("SELECT a, b, c, x, y")
    edits = diff(src, tgt, t=0.75, f=0.0)
    assert not any(isinstance(e, Keep) and isinstance(e.source, sqlglot.exp.Select) for e in edits)
