from auth.ms_token_manager import MsTokenManager

def test_positive_timeout_is_preserved():
    assert MsTokenManager("offline-test", timeout_seconds=4).timeout_seconds == 4
