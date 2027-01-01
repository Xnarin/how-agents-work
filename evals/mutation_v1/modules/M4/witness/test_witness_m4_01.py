import sqlglot
from sqlglot.diff import diff

def test_diff_copies_shared_target_tree():
    expr = sqlglot.parse_one("SELECT a, b FROM t")
    edits = diff(expr, expr)
    assert edits and all(getattr(e, "target", None) is not expr for e in edits)
