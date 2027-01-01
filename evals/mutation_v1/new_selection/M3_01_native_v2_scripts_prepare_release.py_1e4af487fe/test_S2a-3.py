from datetime import date
from pathlib import Path
import pytest
from scripts.prepare_release import update_release_notes

def test_document_header_is_required():
    with pytest.raises(RuntimeError, match="Release Notes"):
        update_release_notes("## Latest Changes\n", "1.2.3", date(2026,1,1), Path("notes.md"))
