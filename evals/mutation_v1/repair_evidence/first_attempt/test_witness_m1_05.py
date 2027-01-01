import asyncio
from tortoise.connection import connections
from tortoise.context import TortoiseContext

def test_connections_proxy_delegates_all_in_active_context():
    async def run():
        async with TortoiseContext() as ctx:
            await ctx.init(db_url="sqlite://:memory:", modules={"models": ["tests.testmodels"]})
            conns = connections.all()
            assert len(conns) == 1
    asyncio.run(run())
