import random
from scripts.corruption_engine import corrupt

def test_sentence_adverbs_can_be_added():
    assert corrupt("문장이 하나다. 그리고 둘이다. 끝이다.", random.Random(0), 1)[1] == ["H-1"]
