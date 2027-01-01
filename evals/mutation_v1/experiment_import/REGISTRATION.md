# 공통 직접 import 재등록

이전 6144 실험의 M1 A/G/S는 기존 테스트의 동적 로딩을 따라 썼고 두 정적 금지 규칙을 위반했다. 이전 판정은 INCONCLUSIVE로 보존한다. 독립 신규 실험 ID는 mutation_v1_40_import_1이다. 이전 등록·잠금·원자료와 결과를 그대로 둔다. 이전 셀을 이어서 실행하지 않는다.

M1부터 M5까지 tools.arxiv_fetch, claude_swap.appearance, auth.ms_token_manager, graphify.google_workspace, scripts.corruption_engine을 직접 import해 mod로 사용한다. A/G/S 사용자 지시문은 같은 슬롯에서 동일하다. 기존 스킬과 채점, 금지 패턴은 그대로다. 저장과 수정 시 정적 경고를 수정할 필요를 표시한다. 기존 금지 패턴은 모든 가능한 우회 표현을 판별하는 완전한 보안 분석기가 아니다.

오프라인 Docker 45회에서 5개 원본과 40개 변이의 모듈 경로 및 실제 파일 바이트 SHA-256을 확인했다. M4는 고정 이미지와 호스트 T0 파일의 CRLF 바이트가 일치했다. Git의 LF 객체와는 줄바꿈 차이가 있다. 모듈 파일 접근과 해시 확인은 격리된 진단 전용이며 평가용 테스트에 제공하지 않는다.

원래 A/G/S의 진단 복사본에서 로더 부분만 직접 import로 바꿨다. 3개 모두 기존 환경에서 pytest 2회씩 통과했다. A 30건과 S 33건은 기존 25건 수집 한도를 넘겼다. G 25건은 정적 검사, 수집, 두 번의 clean 통과 및 15초 기준을 만족했다. 진단 결과는 채점하거나 실험 결과에 넣지 않는다.

이전 32개 정산 요청의 대화 기록을 고정하고 새 지시문과 경고 추가 바이트만 비용에 반영했다. 이전 총액 0.777574달러, 신규 가정 0.780551달러, 6×1.2 환산 5.6200달러다. 추가 입력은 최초 캐시 생성, 이후 캐시 읽기로 가정했다. G 10번째 예약까지 0.549553달러로 허용되지만 11번째는 0.562768달러로 차단된다. 새 지시가 응답을 바꾸므로 실험 완료 예측으로 사용할 수 없다. simulation_initial.json, simulation_long_prompt.json, simulation_short_prompt.json은 초기 문구의 초안이며 simulation.json이 최종 자료다.

6144토큰, 전역 6달러, 셀당 0.55달러, 12턴, 테스트 실행 5회, 12KiB, 모델, 단일 실행과 중단 조건은 그대로다. 별도 신규 예산 DB와 결과 디렉터리를 사용한다. 검증은 node harness/experiment_import/lock.mjs --verify와 node --test tests/test_mutation_import.mjs로 수행한다. 선택·보정·이전 잠금의 연결을 유지한다.
