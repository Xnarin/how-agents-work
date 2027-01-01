import humanize

def test_ordinal_handles_113_teen_suffix_mod_100():
    assert humanize.ordinal(113) == "113th"
