from auth.ms_token_manager import MsTokenManager

def test_whitespace_is_trimmed():
    manager=MsTokenManager("offline-test")
    assert manager.ensure_ms_token({"msToken":" example "})=="example"
