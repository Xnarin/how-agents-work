from pathlib import Path
from scripts.prepare_release import get_release_notes_body

def test_body_without_final_newline_keeps_last_character():
    content = "## 1.2.3\n\n* Fixes"
    assert get_release_notes_body(content, "1.2.3", Path("notes.md")) == "* Fixes\n"
