import pytest
from tortoise.connection import ConnectionHandler

def test_reset_rejects_falsy_non_none_token():
    handler = ConnectionHandler()
    with pytest.raises(AttributeError):
        handler.reset({})
