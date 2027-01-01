import humanize

def test_intcomma_returns_non_numeric_input_unchanged():
    assert humanize.intcomma("not-a-number") == "not-a-number"
