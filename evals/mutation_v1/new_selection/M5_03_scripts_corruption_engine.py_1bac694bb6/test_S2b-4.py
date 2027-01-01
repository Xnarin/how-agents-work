import random
from scripts.corruption_engine import corrupt

def test_three_paragraphs_allow_task_slot():
    text = "학생들이 학교에 간다.\n\n학부모가 소식을 전한다.\n\n교사는 수업을 진행한다."
    assert corrupt(text, random.Random(1), 1)[1] == ["D-12"]
