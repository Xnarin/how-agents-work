from datetime import date
from pathlib import Path
import pytest
from scripts.prepare_release import update_release_notes

def test_latest_changes_heading_is_required():
    text = "---\nhide:\n  - navigation\n---\n\n# Release Notes\n\n## Historical\n"
    with pytest.raises(RuntimeError, match="Latest Changes"):
        update_release_notes(text, "1.2.3", date(2026,1,1), Path("notes.md"))
