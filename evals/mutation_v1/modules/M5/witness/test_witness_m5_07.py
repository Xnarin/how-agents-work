import humanize

def test_intword_at_exact_googol_boundary_returns_plain_digits():
    val = 10**100
    assert humanize.intword(val) == str(val)
