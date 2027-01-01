from retrying import Retrying

def test_no_sleep_returns_zero():
    assert Retrying.no_sleep(1, 0) == 0
