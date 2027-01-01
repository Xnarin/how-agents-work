# 신규 40개 변이 재보정

`calibration_inputs.json`은 이번 검증 전 입력 명세다. 슬롯별 저장소 커밋, 전체 소스 트리 SHA-256(.git 제외), Docker 이미지 ID, 기존 테스트 수집 목록, 변이와 Witness 해시, 사용한 공통 하네스와 선정 기록 해시를 기록한다. 신규 선정 결과에만 적용한다.

저장소 루트에서 다음 명령을 실행한다.

```powershell
node evals/mutation_v1/new_selection/recalibrate.mjs
node --test evals/mutation_v1/new_selection/recalibrate.test.mjs
```

재실행은 별도 작업 복사본에서 진행한다. 입력 명세에 적힌 커밋과 소스 트리, 로컬 이미지 및 M4의 Git archive를 같은 경로에 복원해야 한다. 기존 보고서나 미완료 파일이 있으면 실행을 거부한다. M1, M2, M3, M5는 읽기 전용 호스트 마운트, M4는 고정 이미지의 /work와 단일 파일 오버레이를 사용한다. M3 2위 최종 선정 환경은 host bind다. M2는 xdist 분산만 끈 `-n 0`을 기존 테스트와 Witness 모두에 적용한다.

원본 기존 테스트 2회, 변이별 기존 테스트 1회, Witness 원본 2회와 변이 2회를 실행한다. 전체 성공에는 5개 슬롯 210회가 필요하다. 기존 단일 파일 수집 목록의 일치, 원본 Witness 15초 이하, 변이 Witness 30초 미만, 기존 테스트 60초 미만, 동일한 실패 노드, 전체 및 층별 분모를 확인한다. 시간 초과·오류·설정 또는 해시 불일치는 차단한다.

`calibration_runs.jsonl`은 실행별 결과이며 `calibration_report.json`은 공통 보정기 판정과 시작·종료 입력 해시를 기록한다. 단위 테스트는 원자료와 판정 기록의 일치 및 실패 조건을 점검한다. 기존 등록, 이전 보정 보고서, 유료 실행 권한과 잠금은 별개다.
