# 신규 40개 재등록과 최종 잠금

이번 등록은 저장소 선정과 무료 Docker 보정 이후에 이루어졌다. 최초 등록 및 과거 38개 구성은 별도 기록으로 보존한다. 실험 질문, G/S, 역할별 프롬프트 구조, 채점, 비용 상한, 중단 기준은 기존 프로토콜을 따른다. 과거 프로토콜의 38개 수치와 이전 선정에 관한 설명은 이 구성에 적용되지 않는다.

| 슬롯 | 현재 대상 | 기존 테스트 노드 | 변이 |
| --- | --- | ---: | ---: |
| M1 | tools/arxiv_fetch.py | 25 | 8 |
| M2 | src/claude_swap/appearance.py | 44 | 8 |
| M3 | auth/ms_token_manager.py | 14 | 8 |
| M4 | graphify/google_workspace.py | 7 | 8 |
| M5 | scripts/corruption_engine.py | 5 | 8 |

S1 20개, S2a 9개, S2b 11개이며 모든 비교군에 동일한 분모를 적용한다. S2a 9개 중 FLT-D1이 7개다. M1과 M2에서 각 3개, M3에서 1개다. 도메인은 검색 슬롯 분류이며 실제 모듈의 대표성을 보장하지 않는다. M2의 분산 수집을 끄기 위해 -n 0을 사용한다. M3는 호스트 마운트, M4는 고정 이미지 안의 /work를 사용한다. 모든 슬롯은 모듈별 단일 파일 기존 테스트의 범위에서만 생존을 확인했다.

신규 등록은 registration.json, 잠금은 bundle_lock.json이다. 저장소 루트에서 node harness/18e_bundle_40.mjs --verify를 실행한다. node harness/18a_lock_mutation_eval.mjs --verify는 과거 38개 구성의 대조용이며 새 잠금과 별개다. 신규 잠금은 --lock으로 한 번만 생성한다. 잠금 시 고정된 커밋의 AST와 시드 순서를 Docker에서 재열거한다. 검증 시 기존 등록과 기술 문서, 5개 T0 트리, 이미지, 선정 기록, 실제 변이 및 Witness, 210회 보정과 원자료를 대조한다.

보정 시점의 18_mutation_eval.mjs와 18a_lock_mutation_eval.mjs 및 초기 검증 테스트는 calibration_source에 보존했다. 신규 실행 진입부와 실험별 원장, 일정한 실행 환경을 적용하면서 18 하네스가 달라졌다. 과거 보정 해시는 보존본으로 대조하고 공통 판정 함수와 Docker 명령 생성 함수가 동일한지 별도로 확인한다. 스코어링과 authoring 복사에서 .git 디렉터리를 제외한다.

새 실험 ID는 mutation_v1_40이며 예산 DB는 data/budget_mutation_v1_40.sqlite, 결과는 evals/mutation_v1/runs/mutation_v1_40이다. 셀 직접 호출, 외부 실행기 주입, 별도 실험 ID, DB, 출력 경로 및 비용 상한 변경은 허용하지 않는다. 시작 디렉터리는 한 번만 생성하며 실패나 중단 뒤에도 유지한다. 해당 잠금은 유료 호출 승인이 아니다.
