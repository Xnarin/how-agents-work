import sqlglot
from sqlglot.diff import Move, diff

def test_diff_uses_parent_similarity_to_match_identical_leaves():
    src = sqlglot.parse_one("SELECT (a + 1), (a * 2)")
    tgt = sqlglot.parse_one("SELECT (a * 2), (a + 1)")
    edits = diff(src, tgt, delta_only=True)
    moved_cols = [e for e in edits if isinstance(e, Move) and isinstance(e.source, sqlglot.exp.Column)]
    assert len(moved_cols) == 0
