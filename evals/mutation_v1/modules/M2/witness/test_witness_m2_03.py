import asyncio
import pytest
import twscrape.db as db_mod

def test_check_version_raises_system_error_for_old_sqlite(monkeypatch):
    async def fake_version():
        return "3.0.0"
    monkeypatch.setattr(db_mod, "get_sqlite_version", fake_version)
    with pytest.raises(SystemError, match="too old"):
        asyncio.run(db_mod.check_version())
