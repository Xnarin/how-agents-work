from retrying import Retrying

def test_exponential_sleep_clamps_negative_delay_to_zero():
    r = Retrying(wait_exponential_multiplier=-10)
    assert r.exponential_sleep(1, 0) == 0
