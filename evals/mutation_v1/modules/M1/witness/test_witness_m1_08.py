import asyncio
from tortoise.connection import connections
from tortoise.context import TortoiseContext
from tortoise.models import Model
from tortoise import fields


class WitnessRecord(Model):
    id = fields.IntField(primary_key=True)


def test_connections_proxy_getattr_returns_bound_method():
    async def run():
        async with TortoiseContext() as ctx:
            await ctx.init(db_url="sqlite://:memory:", modules={"models": [__name__]})
            conn = connections.get("default")
            assert conn is not None
    asyncio.run(run())
