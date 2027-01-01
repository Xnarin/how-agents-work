import asyncio
import sqlite3
from twscrape.db import lock_retry

def test_lock_retry_max_retries_two_performs_retry_on_lock(monkeypatch):
    async def fake_sleep(_):
        return None
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    attempts = []

    @lock_retry(max_retries=2)
    async def succeed_second():
        attempts.append(1)
        if len(attempts) == 1:
            raise sqlite3.OperationalError("database is locked")
        return "second-ok"

    assert asyncio.run(succeed_second()) == "second-ok"
    assert len(attempts) == 2
