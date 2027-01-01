from graphify.google_workspace import google_workspace_enabled

def test_whitespace_around_flag():
    assert google_workspace_enabled(" yes ")
