import random
from scripts.corruption_engine import corrupt

def test_paragraph_boundaries_remain():
    text = "문장이 하나다. 그리고 둘이다. 끝이다.\n\n마무리한다."
    result, tags = corrupt(text, random.Random(0), 1)
    assert tags == ["H-1"]
    assert result.endswith("\n\n마무리한다.")
