import random
from scripts.corruption_engine import corrupt

def test_negation_contrast_can_be_inserted():
    result = corrupt("시장보다 경쟁이 중요하다.", random.Random(0), 1)
    assert result[1] == ["C-14"]
