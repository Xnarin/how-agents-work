import random
from retrying import Retrying

def test_wait_random_default_max_is_1000(monkeypatch):
    seen = []
    def fake_randint(lo, hi):
        seen.append((lo, hi))
        return lo
    monkeypatch.setattr(random, "randint", fake_randint)
    r = Retrying(wait_random_min=500)
    assert r.wait(1, 0) == 500
    assert seen == [(500, 1000)]
