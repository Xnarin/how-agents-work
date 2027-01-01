# 6차 재선정 기록

기존 등록, 로그, 변이, 최초 보정 자료를 그대로 둔 별도 실행이다. `queries.json`은 현행 명세의 다섯 쿼리와 GitHub 응답 원본 `M*_search.json`의 SHA-256, 별점 내림차순 상위 15개를 보관한다. M1 첫 시도는 PowerShell 인자 구성 오류로 422를 받았고 `M1_response.txt`에 보존했다. 실제 등록 문자열을 다시 전달해 검색했다. M2와 M4는 최초 등록 후 변경된 현행 문자열을 그대로 사용했다.

각 저장소의 체크아웃은 Git 제외 경로 `evals/mutation_v1/.cache/new_selection`에 있다. `*_inventory.json`에 커밋, 순번, 라이선스, 블랙리스트, 짝 테스트 및 행 수를 기록했다. 파일 쌍은 `test_<stem>.py` 또는 `<stem>_test.py`를 확인하며 이름이 겹칠 때는 소스 경로나 모듈 참조를 추가 확인한다. 모듈 경로 사전순으로 검증하고 개별 파일의 결과 경로는 모듈 경로와 테스트 경로 해시를 함께 쓴다. 도메인 수동 필터는 적용하지 않았다. 초기 진단은 `preliminary/`에 분리했다.

`inspect.mjs`는 후보마다 2회 clean 결과와 기계 생성 풀을 남긴다. `sequence.mjs <모듈 증거 파일명에서 .json을 뺀 값>`은 S2a, S2b, S1 순서로 등록 시드의 순위를 따라 중복을 확인하고 기존 테스트 생존을 검증한다. 증인이 없는 생존 후보에서 대기하고, 해당 후보의 공개 API 테스트를 추가한 뒤 재개한다. 재개 시 기존 결과와 해시를 대조하며, 이전 모듈의 실패를 이유로 다른 후보를 건너뛰지 않는다. 층별 잔여 수가 최소치를 채울 수 없으면 종료한다. `decisions.jsonl`에 실제 기존 테스트 및 증인 실행 결과와 결정 사유를 기록한다. 채택된 경우 `record.mjs`는 변이·증인 SHA-256과 2회 clean 통과 및 2회 변이 실패를 확인해 별도 결과를 작성한다.

M1은 1위 저장소의 `tools/arxiv_fetch.py`와 `tests/test_arxiv_fetch.py`를 사용했다. 첫 조사에서 도메인 용어가 있는 두 파일을 별도 진단했으나 이 결과는 선정에 쓰지 않았다. M2는 1위의 6개 짝 테스트 모두 seqio 누락으로 수집이 실패했다. 필수 pandas<2.0.0의 Python 3.12 바이너리 및 소스 빌드 검사도 실패했다. 2위의 `claude-swap`은 별도의 Dockerfile로 프로젝트 및 테스트 의존성을 설치했다. xdist 기본 동작에서 pytest controller가 수집 nodeid 0건을 보고했으므로 동일 파일·테스트·시간 제한을 유지하며 `-n 0`으로 프로세스 분산만 비활성화했다. `node evals/mutation_v1/new_selection/inspect.mjs M2_02 gitself-mut-m2-02:py312 -n 0`으로 같은 설정을 사용한다. 첫 쌍 app_bundle.py는 clean 실패, 다음 appearance.py는 44건 모두 통과했다. M5 1·2위에서는 행 수와 짝 테스트 조건을 충족한 모듈이 없었다.

이 기록은 신규 후보 선정을 위한 자료이며 기존 등록이나 실행 권한을 변경하지 않는다.
