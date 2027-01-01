import humanize

def test_clamp_formats_zero_value_instead_of_returning_none():
    assert humanize.clamp(0) == "0"
