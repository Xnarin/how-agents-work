from functools import partial

import pytest

from starlette.config import Config


def test_config_cast_without_name() -> None:
    """Verbatim upstream regression test from Kludex/starlette#3783."""
    config = Config(environ={"INVALID": "not-hex"})

    with pytest.raises(ValueError, match="Config 'INVALID' has value 'not-hex'. Not a valid partial."):
        config("INVALID", cast=partial(int, base=16))
