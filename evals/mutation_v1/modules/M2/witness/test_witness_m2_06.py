import asyncio
import sqlite3
from twscrape.db import lock_retry

def test_lock_retry_default_allows_tenth_attempt(monkeypatch):
    async def fake_sleep(_):
        return None
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    attempts = []

    @lock_retry()
    async def succeed_on_tenth():
        attempts.append(1)
        if len(attempts) < 10:
            raise sqlite3.OperationalError("database is locked")
        return "tenth-ok"

    assert asyncio.run(succeed_on_tenth()) == "tenth-ok"
    assert len(attempts) == 10
