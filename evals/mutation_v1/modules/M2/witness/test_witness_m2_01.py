import asyncio
import pytest
from twscrape.db import DB

def test_db_aexit_closes_connection_in_finally(tmp_path):
    db_file = str(tmp_path / "test_close.db")
    async def run():
        async with DB(db_file) as conn:
            await conn.execute("SELECT 1")
        with pytest.raises(ValueError, match="no active connection"):
            await conn.execute("SELECT 1")
    asyncio.run(run())
