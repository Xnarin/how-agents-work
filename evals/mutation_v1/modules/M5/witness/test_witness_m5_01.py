import humanize

def test_clamp_honors_zero_ceil():
    assert humanize.clamp(5, ceil=0) == ">0"
