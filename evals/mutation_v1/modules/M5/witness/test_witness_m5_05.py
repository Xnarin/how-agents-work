import humanize

def test_intword_formats_below_googol_power_99():
    res = humanize.intword(10**99)
    assert "decillion" in res
