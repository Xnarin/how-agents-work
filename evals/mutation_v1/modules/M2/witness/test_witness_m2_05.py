import asyncio
import sqlite3
from twscrape.db import lock_retry

def test_lock_retry_returns_value_on_final_attempt(monkeypatch):
    async def fake_sleep(_):
        return None
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    attempts = []

    @lock_retry(max_retries=2)
    async def flaky():
        attempts.append(1)
        if len(attempts) == 1:
            raise sqlite3.OperationalError("database is locked")
        return "final-ok"

    assert asyncio.run(flaky()) == "final-ok"
    assert len(attempts) == 2
