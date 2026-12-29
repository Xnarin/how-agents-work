import unittest

from cachetools import TTLCache
from tests import TimedCacheTestMixin


class HiddenTTLCacheTimerBackwardsTest(unittest.TestCase):
    """Verbatim upstream regression test from tkem/cachetools#489 (commit ec33a65aba)."""

    def test_ttl_timer_backwards(self):
        timer = TimedCacheTestMixin.Timer()
        cache = TTLCache[int, int, int](maxsize=2, ttl=10, timer=timer)

        timer.time = 5
        cache[1] = 1  # expires at 15
        timer.time = 0  # the timer goes backwards
        cache[2] = 2  # would expire at 10, before 1
        self.assertEqual(1, cache[1])  # least recently used is now 2

        # no item expires before one that was set earlier
        timer.time = 12
        self.assertEqual([], cache.expire())
        self.assertEqual(2, len(cache))
        cache[3] = 3  # evicts 2
        self.assertEqual([1, 3], list(cache))

        timer.time = 15
        self.assertEqual([(1, 1)], cache.expire())
        self.assertEqual([3], list(cache))
