from pathlib import Path
from datetime import date
from scripts.prepare_release import update_release_notes

def test_only_top_heading_is_updated():
    text = "---\nhide:\n  - navigation\n---\n\n# Release Notes\n\n## Latest Changes\n\n# Release Notes\n\n## Latest Changes\n"
    result = update_release_notes(text, "1.2.3", date(2026,1,1), Path("notes.md"))
    assert result.count("## 1.2.3") == 1
