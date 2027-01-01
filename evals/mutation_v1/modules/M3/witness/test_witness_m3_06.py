import time
import pytest
from retrying import Retrying

def test_stop_max_delay_uses_elapsed_milliseconds(monkeypatch):
    clock = iter([1000.0, 1000.2, 1000.4])
    monkeypatch.setattr(time, "time", lambda: next(clock))
    monkeypatch.setattr(time, "sleep", lambda s: None)
    calls = []
    def fail():
        calls.append(1)
        raise ValueError("fail")
    r = Retrying(stop_max_delay=100, stop_max_attempt_number=5, wait_fixed=0)
    with pytest.raises(ValueError):
        r.call(fail)
    assert len(calls) == 1
