import asyncio
from tortoise.connection import connections
from tortoise.context import TortoiseContext
from tortoise.models import Model
from tortoise import fields


class WitnessRecord(Model):
    id = fields.IntField(primary_key=True)


def test_connections_proxy_delegates_all_in_active_context():
    async def run():
        async with TortoiseContext() as ctx:
            await ctx.init(db_url="sqlite://:memory:", modules={"models": [__name__]})
            conns = connections.all()
            assert len(conns) == 1
    asyncio.run(run())
