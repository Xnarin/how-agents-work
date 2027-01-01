import sqlglot
from sqlglot.diff import ChangeDistiller

def test_change_distiller_accepts_none_matchings():
    src = sqlglot.parse_one("SELECT 1")
    tgt = sqlglot.parse_one("SELECT 2")
    edits = ChangeDistiller().diff(src, tgt, matchings=None)
    assert len(edits) > 0
