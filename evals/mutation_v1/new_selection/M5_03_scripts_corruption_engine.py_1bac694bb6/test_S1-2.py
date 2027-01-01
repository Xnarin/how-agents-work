import random
from scripts.corruption_engine import corrupt

def test_two_paragraphs_allow_conclusion():
    text = "학생들이 학교에 간다.\n\n학부모가 소식을 전한다."
    assert corrupt(text, random.Random(5), 1)[1] == ["D-1"]
