from datetime import date
from pathlib import Path
import pytest
from scripts.prepare_release import update_release_notes

def test_bad_front_matter_precedes_body_validation():
    with pytest.raises(RuntimeError) as error:
        update_release_notes("## Latest Changes\n", "1.2.3", date(2026,1,1), Path("notes.md"))
    assert "Release Notes" in str(error.value)
    assert "Latest Changes" not in str(error.value)
