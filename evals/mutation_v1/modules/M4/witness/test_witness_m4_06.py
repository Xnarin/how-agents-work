import sqlglot
from sqlglot.diff import ChangeDistiller, Keep

def test_change_distiller_default_delta_only_is_false():
    src = sqlglot.parse_one("SELECT 1")
    tgt = sqlglot.parse_one("SELECT 1")
    edits = ChangeDistiller().diff(src, tgt)
    assert any(isinstance(e, Keep) for e in edits)
