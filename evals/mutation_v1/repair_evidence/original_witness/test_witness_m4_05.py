import sqlglot
from sqlglot.diff import Keep, diff

def test_diff_matches_node_at_exact_t_threshold():
    # 5 leaves on each side, 3 common => leaf_similarity_score == 0.60 == t; >= matches, > fails!
    src = sqlglot.parse_one("SELECT a, b, c, d, e")
    tgt = sqlglot.parse_one("SELECT a, b, c, x, y")
    edits = diff(src, tgt, t=0.6, f=0.0)
    assert any(isinstance(e, Keep) and isinstance(e.source, sqlglot.exp.Select) for e in edits)
