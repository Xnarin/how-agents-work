import sqlglot.expressions as exp
from sqlglot.diff import Update, diff

def test_diff_distinguishes_false_non_expression_arg_from_none():
    src = exp.Ordered(this=exp.column("a"), desc=False)
    tgt = exp.Ordered(this=exp.column("a"))
    edits = diff(src, tgt, delta_only=True)
    assert any(isinstance(e, Update) and isinstance(e.source, exp.Ordered) for e in edits)
