from auth.ms_token_manager import MsTokenManager

def test_custom_configuration_endpoint_is_preserved():
    location="https://example.invalid/config"
    assert MsTokenManager("offline-test",conf_url=location).conf_url==location
