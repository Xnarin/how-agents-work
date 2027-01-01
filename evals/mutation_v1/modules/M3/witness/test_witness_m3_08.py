import time
from retrying import Retrying

def test_start_time_millisecond_scale_allows_retry_when_elapsed_is_zero(monkeypatch):
    monkeypatch.setattr(time, "time", lambda: 1000.0)
    monkeypatch.setattr(time, "sleep", lambda s: None)
    attempts = []
    def succeed_second():
        attempts.append(1)
        if len(attempts) == 1:
            raise ValueError("first")
        return "ok"
    r = Retrying(stop_max_delay=500, wait_fixed=0)
    assert r.call(succeed_second) == "ok"
    assert len(attempts) == 2
