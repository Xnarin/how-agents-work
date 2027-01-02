---
title: "Interactive Chaos Lab — 스트리밍·도구 장애 시뮬레이터"
interactiveWidget: chaos-lab
---

# Interactive Chaos Lab — 스트리밍·도구 장애 시뮬레이터

AI Agent 실행 중 연결이 끊기거나 프로세스가 강제 종료되면 어떤 문제가 생기고, 어떤 런타임 가드로 막을 수 있는지 **8개 핵심 장애 시나리오(`S1`–`S6`)**를 브라우저에서 바로 비교해 볼 수 있습니다.

## 로컬에서 실제 장애 재현하기 (`$0`, API 키 불필요)

위 시뮬레이터는 상태 전이 원리를 시각화한 것이며, 실제 로컬 HTTP SSE 서버 절단과 **5개 OS 프로세스(`child_process.fork()`) 경합 실험**은 아래 명령어로 바로 실행할 수 있습니다.

```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install

npm run lab:reliability      # 8개 결정적 SSE/도구 장애 시나리오 + 시드 100회 모의 벤치마크
npm run lab:multiprocess     # 5-OS-프로세스 JSONL vs. SQLite 경합 비교 (중복 부수효과 8 → 0)
```

## 실제 실험 결과 요약

| 검증 항목 | 기본 구현 (Naive / JSONL) | 방어 구현 (Hardened / SQLite) | 상세 보고서 |
|---|---|---|---|
| **단일 프로세스 결정적 장애 (`S1`–`S6`)** | `0 / 8` 통과 | **`8 / 8` 통과** | [Case Study #1](/case-studies/01-stream-tool-reliability) |
| **5-OS-프로세스 경합 중복 부수효과** | `8`건 발생 | **`0`건** (`8 → 0`) | [Case Study #1](/case-studies/01-stream-tool-reliability) |
| **동일 ID · 다른 인자 충돌 감지** | `0 / 4` | **`4 / 4` 차단** (`IDEMPOTENCY_CONFLICT`) | [학습·면접 가이드](/case-studies/01-stream-tool-reliability-study-guide) |
