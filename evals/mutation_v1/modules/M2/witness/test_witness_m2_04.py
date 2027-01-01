import asyncio
import pytest
import twscrape.db as db_mod

def test_check_version_splits_patch_component_before_float_compare(monkeypatch):
    async def fake_version():
        return "3.0.1"
    monkeypatch.setattr(db_mod, "get_sqlite_version", fake_version)
    with pytest.raises(SystemError, match="too old"):
        asyncio.run(db_mod.check_version())
