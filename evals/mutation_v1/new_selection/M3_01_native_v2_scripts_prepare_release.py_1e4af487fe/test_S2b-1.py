import pytest
from scripts.prepare_release import parse_version

def test_invalid_version_has_clear_message():
    with pytest.raises(ValueError, match="Expected format"):
        parse_version("1.2")
