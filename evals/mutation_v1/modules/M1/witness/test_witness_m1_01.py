import asyncio
from tortoise.connection import ConnectionHandler

def test_close_all_uninitialized_handler_is_noop():
    handler = ConnectionHandler()
    asyncio.run(handler.close_all())
