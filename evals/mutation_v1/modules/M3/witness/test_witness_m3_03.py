from retrying import Retrying

def test_incrementing_sleep_clamps_negative_delay_to_zero():
    r = Retrying(wait_incrementing_start=-100, wait_incrementing_increment=-50)
    assert r.incrementing_sleep(1, 0) == 0
