import random
from scripts.corruption_engine import corrupt

def test_first_paragraph_survives_conclusion():
    text = "학생들이 학교에 간다.\n\n학부모가 소식을 전한다."
    result, tags = corrupt(text, random.Random(5), 1)
    assert tags == ["D-1"]
    assert result.split("\n\n")[0] == "학생들이 학교에 간다."
