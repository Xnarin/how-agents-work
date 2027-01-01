import humanize

def test_clamp_honors_zero_floor():
    assert humanize.clamp(-5, floor=0) == "<0"
