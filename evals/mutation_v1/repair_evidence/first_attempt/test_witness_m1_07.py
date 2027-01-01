import asyncio
from tortoise.connection import connections
from tortoise.context import TortoiseContext

def test_connections_proxy_db_config_returns_config_dict():
    async def run():
        async with TortoiseContext() as ctx:
            await ctx.init(db_url="sqlite://:memory:", modules={"models": ["tests.testmodels"]})
            cfg = connections.db_config
            assert isinstance(cfg, dict) and "default" in cfg
    asyncio.run(run())
