import asyncio
import twscrape.db as db_mod

def test_db_aenter_runs_migrate_only_once_per_path(tmp_path, monkeypatch):
    db_file = str(tmp_path / "once.db")
    calls = []
    orig_migrate = db_mod.migrate
    async def spy_migrate(conn):
        calls.append(1)
        return await orig_migrate(conn)
    monkeypatch.setattr(db_mod, "migrate", spy_migrate)

    async def run():
        async with db_mod.DB(db_file):
            pass
        async with db_mod.DB(db_file):
            pass

    asyncio.run(run())
    assert len(calls) == 1
