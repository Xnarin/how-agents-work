import asyncio
from tortoise.connection import get_connection
from tortoise.context import TortoiseContext
from tortoise.models import Model
from tortoise import fields


class WitnessRecord(Model):
    id = fields.IntField(primary_key=True)


def test_get_connection_returns_client_in_active_context():
    async def run():
        async with TortoiseContext() as ctx:
            await ctx.init(db_url="sqlite://:memory:", modules={"models": [__name__]})
            conn = get_connection("default")
            assert conn is not None
            assert conn.connection_name == "default"
    asyncio.run(run())
