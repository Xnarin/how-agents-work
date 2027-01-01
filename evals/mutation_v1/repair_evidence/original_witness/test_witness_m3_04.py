from retrying import Retrying

def test_wait_incrementing_start_zero_is_preserved_not_replaced_by_default():
    r = Retrying(wait_incrementing_start=0, wait_incrementing_increment=50)
    assert r.wait(1, 0) == 0
