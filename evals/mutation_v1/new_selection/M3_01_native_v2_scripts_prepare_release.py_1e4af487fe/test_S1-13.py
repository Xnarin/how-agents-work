from pathlib import Path
from scripts.prepare_release import update_version_file

def test_only_release_assignment_is_modified():
    source = '__version__ = "1.0.0"\n__other__ = "1.0.0"\n'
    assert update_version_file(source,"1.0.1",Path("version.py")) == '__version__ = "1.0.1"\n__other__ = "1.0.0"\n'
