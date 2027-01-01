import pytest
from tortoise.connection import ConnectionHandler
from tortoise.exceptions import ConfigurationError

def test_get_uninitialized_preserves_not_initialised_error():
    handler = ConnectionHandler()
    with pytest.raises(ConfigurationError, match="not initialised"):
        handler.get("default")
