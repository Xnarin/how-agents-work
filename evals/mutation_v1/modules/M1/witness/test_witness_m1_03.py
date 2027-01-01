from tortoise.connection import ConnectionHandler

def test_reset_restores_previous_connection_state():
    handler = ConnectionHandler()
    sentinel = object()
    token = handler.set("default", sentinel)
    handler.reset(token)
    assert handler.discard("default") is None
