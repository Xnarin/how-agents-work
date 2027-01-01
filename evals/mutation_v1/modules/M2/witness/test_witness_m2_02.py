import asyncio
import sqlite3
import pytest
from twscrape.db import lock_retry

def test_lock_retry_does_not_retry_non_lock_operational_error(monkeypatch):
    async def fake_sleep(_):
        return None
    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    calls = []

    @lock_retry(max_retries=4)
    async def failing_query():
        calls.append(1)
        raise sqlite3.OperationalError("no such table: nonexistent")

    async def run():
        with pytest.raises(sqlite3.OperationalError, match="no such table"):
            await failing_query()
    asyncio.run(run())
    assert len(calls) == 1
