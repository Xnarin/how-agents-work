import random
from scripts.corruption_engine import corrupt

def test_two_sentences_do_not_trigger_density_rule():
    result = corrupt("학생들이 학교에 간다. 교사가 수업을 시작한다.", random.Random(0), 1)
    assert result is None or "H-1" not in result[1]
