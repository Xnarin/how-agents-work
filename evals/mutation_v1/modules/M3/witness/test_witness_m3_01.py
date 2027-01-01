import random
import time
import pytest
from retrying import Retrying

def test_wait_jitter_max_adds_positive_jitter_to_sleep(monkeypatch):
    sleeps = []
    monkeypatch.setattr(time, "sleep", lambda s: sleeps.append(s))
    monkeypatch.setattr(random, "random", lambda: 0.5)
    r = Retrying(stop_max_attempt_number=2, wait_fixed=0, wait_jitter_max=100)
    with pytest.raises(RuntimeError):
        r.call(lambda: (_ for _ in ()).throw(RuntimeError("boom")))
    assert len(sleeps) == 1
    assert sleeps[0] == pytest.approx(0.05)
