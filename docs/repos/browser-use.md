---
repo_id: "browser-use"
title: "Browser Use"
github: "browser-use/browser-use"
commit_sha: "68dd14f0b5203a086dac0f50acee6b3322e4bd7f"
chapters: ["01", "06", "05"]
---

# Browser Use 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [browser-use/browser-use](https://github.com/browser-use/browser-use)
- **분석 기준 커밋:** [`68dd14f0b520`](https://github.com/browser-use/browser-use/tree/68dd14f0b5203a086dac0f50acee6b3322e4bd7f)

## 핵심 아키텍처 요약
browser-use 1.0의 에이전트는 Pydantic AI 루프 하나와 영속 Python REPL 하나로 구성됩니다. REPL은 browser-harness를 실행하며, 모델은 매 스텝 하나의 Python 셀을 작성해 browser-harness 헬퍼와 raw CDP로 페이지를 직접 조작합니다(loop.py L1, legacy.py L23). 0.x의 DOM 직렬화 엔진, 플래너, 메모리, 루프 탐지기는 제거되었습니다(service.py REMOVED, legacy.py _MODULES). 그 대신 다음 장치들이 컨텍스트와 안정성을 관리합니다. 셀 출력 12,000자 절단, 스크린샷 일괄 프루닝, 서버 측 또는 요약 체크포인트 기반 컴팩션, 예산 90% 시점의 delivery-only 턴, 행(hang)된 셀만 죽이고 재시작하는 워커 서브프로세스입니다. 모델 요청 오류는 일시적 오류(429, 5xx, 연결 오류)와 그 외로 나누어 별도의 재시도 예산(11회)으로 처리합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `loop.py (Session / python tool)` | Pydantic AI 에이전트 루프입니다. 스텝·시간 예산, delivery-only 턴, 스크린샷 프루닝, 컴팩션 상태, 일시적 오류 재시도를 관리합니다. | [loop.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py) |
| `Agent (service.py)` | 0.x 호환 공개 API입니다. 제거된 옵션을 1.0의 대안으로 안내하고 max_context_chars 같은 설정을 Session으로 전달합니다. | [service.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py) |
| `Repl (repl/session.py)` | REPL 워커의 부모 측입니다. 타임아웃 시 워커를 kill 후 재시작하고, 셀 출력 절단(clip)과 시크릿 마스킹(redact)을 수행합니다. | [session.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py) |
| `REPL worker (repl/worker.py)` | 자식 프로세스로 셀을 실행합니다. 셀 출력을 파일로 남기고, 이미지 수·크기를 제한하며, CellStats 텔레메트리(URL 재방문 해시 등)를 수집합니다. | [worker.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py) |
| `legacy.py` | 제거된 0.x 모듈(dom, memory, message_manager 등)을 import하면 1.0의 대안을 알려 주는 에러를 냅니다. | [legacy.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py) |
| `Browser` | 클라우드, 로컬 Chromium, 사용자 Chrome 중 무엇을 구동할지 결정하고 생성·다운로드 타임아웃을 관리합니다. | [browser.py](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py) |

## 추출된 핵심 메커니즘

### [Ch.01] DOM 직렬화를 폐기하고 모델이 Python으로 직접 추출, 셀 출력은 12,000자 절단 후 전문은 파일로
1.0은 0.x의 DOM 트리 직렬화 엔진(browser_use.dom)을 제거했습니다. 모델이 REPL 셀에서 js()나 CDP로 필요한 정보만 골라 print합니다. 워커는 셀 출력을 파일로 캡처하고, clip()이 MAX_OUTPUT_CHARS(12,000자)에서 자른 뒤 전문 파일 경로를 덧붙입니다. 이미지도 셀당 4장, 최대 변 2048px로 제한합니다.

**동작 흐름:**
- 모델이 python(code) 도구를 호출합니다.
- repl.call('exec', ...)가 워커에서 셀을 실행하고, stdout과 stderr를 셀별 파일에 기록합니다.
- clip(text, path)가 12,000자를 넘는 출력을 자르고 '[Truncated. Full captured output: {path}]'를 붙입니다.
- loop.python()이 r['output']에 오류를 덧붙여 도구 결과로 반환합니다.

**핵심 파라미터/상수:** `MAX_OUTPUT_CHARS = 12_000`, `MAX_IMAGES_PER_CELL = 4`, `MAX_IMAGE_SIDE = 2048`, `MAX_IPC_REQUEST = 65_536 - 128`

**실제 구현 코드:**
- [session.py (L42-L42)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L42-L42) — `MAX_OUTPUT_CHARS`: 셀당 출력 상한입니다. 워커에서 잘라 거대한 print가 채널을 넘지 않게 합니다.
- [session.py (L208-L219)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L208-L219) — `clip / _head`: 절단 후 전문 경로를 안내합니다. 행된 셀이 기가바이트를 출력했어도 파일 앞부분만 읽습니다.
- [worker.py (L63-L64)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L63-L64) — `MAX_IMAGES_PER_CELL / MAX_IMAGE_SIDE`: 셀당 이미지 수와 크기 상한입니다(OpenAI patch 한도 대응).
- [legacy.py (L23-L23)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L23-L23) — `_IN_PYTHON`: DOM, Page, Element API가 없고 Python과 raw CDP로 페이지를 구동한다는 1.0 방침입니다.
- [loop.py (L209-L211)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L209-L211) — `python`: 이미 절단된 출력에 오류 메시지를 붙여 모델에게 반환합니다.

- 📌 **개발자 직접 근거:** session.py L42 주석: 'per cell, cut in the worker so a huge print never crosses the channel' / session.py L214 _head docstring: 'a cell may have printed gigabytes before it hung' / worker.py L64 주석: 'full-page captures exceeded OpenAI's 30k-patch limit (bub2-002)' / legacy.py L76: 'browser_use.dom' 모듈을 _IN_PYTHON(DOM API 없음)으로 매핑
- 🧠 **AI 코드 추론:** PR #4587처럼 대형 DOM 직렬화의 성능·정확도 문제를 계속 패치하는 대신, 추출 책임을 모델의 코드로 넘겨 직렬화 계층 자체를 없앤 것으로 보입니다. / 절단을 부모가 아니라 워커에서 수행해 IPC 대역과 메모리 폭주를 근원에서 차단합니다.

### [Ch.01] 프롬프트 캐시를 고려한 스크린샷 일괄 프루닝 (20개 누적 시 최근 2개만 유지)
스크린샷이 붙은 도구 결과가 PRUNE_IMAGES_AT(20)개까지 쌓이면, 최신 KEEP_IMAGE_RESULTS(2)개를 제외한 이미지를 한 번에 제거합니다. 매 스크린샷마다 프루닝하면 이전 메시지가 바뀌어 프로바이더 프롬프트 캐시가 깨지므로, 일괄 처리로 캐시 미스 횟수를 줄입니다.

**동작 흐름:**
- screenshot()이 네이티브 이미지를 도구 결과에 첨부합니다.
- 이미지를 담은 도구 결과 수를 셉니다.
- PRUNE_IMAGES_AT에 도달하면 최신 2개를 뺀 나머지의 이미지를 제거합니다.
- 이후 요청은 새 접두부로 다시 캐시를 쌓습니다.

**핵심 파라미터/상수:** `PRUNE_IMAGES_AT = 20`, `KEEP_IMAGE_RESULTS = 2`, `Session.vision (use_vision=False면 이미지를 보내지 않음)`

**실제 구현 코드:**
- [loop.py (L88-L93)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93) — `PRUNE_IMAGES_AT / KEEP_IMAGE_RESULTS`: 일괄 프루닝 임계값과 캐시 손실에 대한 근거 주석입니다.
- [loop.py (L142-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L142-L142) — `Session.vision`: use_vision=False면 screenshot 이미지를 모델에 보내지 않습니다.

- 📌 **개발자 직접 근거:** loop.py L88-91 주석: 매 스크린샷마다 프루닝하면 매 요청이 캐시 미스가 되었다는 실측 기록('BU Bench 1.0.3: 705 steps, 27.8M input, 1.6M cached'). 'Not never: Anthropic rejects a request with more than 100 images.' / loop.py L4 docstring: 'native screenshots with only the last two kept'
- 🧠 **AI 코드 추론:** 토큰 절감보다 캐시 접두부 안정성을 우선한 설계로, 히스테리시스(20개 누적 후 2개로 축소)를 두어 재작성 빈도를 낮춥니다.

### [Ch.01] 서버 측 컴팩션 우선, 그 외에는 75% 임계 요약 체크포인트로 히스토리 압축
0.x의 memory, message_compaction, max_history_items를 제거하고 단일 컴팩션 경로로 통합했습니다. OpenAI Responses나 게이트웨이처럼 서버가 컴팩션하는 경우에는 그쪽에 맡깁니다. 그렇지 않으면 대화가 max_context_chars의 75%를 넘을 때 messages[:covered]를 요약 checkpoint 메시지로 대체합니다. 컨텍스트 윈도 초과 오류가 나면 강제 컴팩션을 한 번만 수행합니다.

**동작 흐름:**
- max_context_chars를 정합니다. 기본값은 모델 컨텍스트 토큰당 4자입니다.
- 대화 문자 수가 75%를 넘으면 요약기를 호출해 Session.checkpoint와 covered를 갱신합니다.
- 이후 요청은 messages[:covered] 대신 checkpoint를 전송합니다.
- ModelContextWindowExceededError가 나면 overflowed_step을 기록하고 compact_on_retry로 한 번만 컴팩션합니다.
- 요약 응답(summaries)도 usage와 cost에 합산합니다.

**핵심 파라미터/상수:** `max_context_chars (75% 초과 시 컴팩션, 기본값은 토큰당 4자)`, `Session.checkpoint / covered / usage_after`, `Session.overflowed_step / compact_on_retry`, `OpenAICompaction / CompactionPart (서버 측 컴팩션)`

**실제 구현 코드:**
- [loop.py (L154-L158)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L154-L158) — `Session (Compaction fields)`: 체크포인트, 커버 범위, 오버플로 스텝, 한 번만 컴팩션하는 플래그입니다.
- [loop.py (L166-L166)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L166-L166) — `Session.summaries`: 요약기 응답을 usage와 cost에 포함합니다.
- [service.py (L235-L237)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L235-L237) — `Agent docstring (max_context_chars)`: 75% 임계값, 토큰당 4자 기본값, 서버 측 컴팩션 시 미사용 조건을 설명합니다.
- [service.py (L121-L122)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L121-L122) — `REMOVED (memory / max_input_tokens)`: 0.x 메모리 옵션을 자동 컴팩션으로 대체했습니다.
- [legacy.py (L78-L78)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L78-L78) — `_MODULES['browser_use.agent.memory']`: 모든 결과는 대화에 남고 장기 실행은 자체 컴팩션된다는 안내입니다.

- 📌 **개발자 직접 근거:** loop.py L4 docstring: 'compaction (server-side, else a summary checkpoint)' / service.py L235-237: 'past 75% of this many characters of conversation the agent compacts its history into a summary checkpoint (default 4 per token ... not used where the provider compacts server-side)' / loop.py L158 주석: 'consume a context-window error only once, even across 429 retries'
- 🧠 **AI 코드 추론:** 별도의 메모리 모듈 대신 대화 자체를 단일 진실 원천으로 유지하고, 압축만 계층화해 상태 불일치를 줄입니다. / usage_after로 체크포인트 전후의 토큰 측정을 구분해, 압축 후 임계 판단이 오염되지 않게 합니다.

### [Ch.06] 시간·스텝 예산 90% 지점의 delivery-only 턴과 1회성 delivery repair
Session.delivery_at()은 시간 예산의 90% 지점에서 delivery-only 턴을 시작합니다. 예산이 짧으면 최대 30초를 확보하도록 더 일찍 시작합니다. 그 이후 python 셀은 실행되지 않고 NO_TIME 또는 NOT_RUN을 반환하며, 모델에는 DELIVER_NOW 프롬프트로 finish 또는 finish_from_repl만 요구합니다. 검증된 결과 없이 끝나면 DELIVERY_REPAIR 턴을 딱 한 번 줍니다. 0.x의 loop_detection_window 같은 휴리스틱 루프 탐지는 제거되고 예산 기반 종료로 대체되었습니다.

**동작 흐름:**
- python()이 left = delivery_at() - 경과시간을 계산하고, left <= 0이면 [NO_TIME]을 반환합니다.
- 셀 타임아웃은 min(cell_timeout_s + grace, max(left, 1.0))로 정해 delivery 시간을 침범하지 않습니다.
- max_steps, timeout, browser_gone 중 하나에 도달하면 budget_hit을 기록하고 finalizing 상태로 전환합니다.
- DELIVER_NOW 프롬프트와 DELIVERY_TOOLS 강제로 결과를 제출하게 합니다.
- 검증된 결과가 없으면 DELIVERY_REPAIR 단일 턴을 실행합니다.
- partial()로 checkpoint(partial=True) 값을 복구해 타임아웃에도 부분 결과를 반환합니다.

**핵심 파라미터/상수:** `timeout_s = 1700`, `max_steps = 1000`, `cell_timeout_s = 120`, `delivery_at = timeout_s - max(0.1*timeout_s, min(30, 0.5*timeout_s))`, `ultrafast grace = 10 s`, `DELIVERY_TOOLS = ['finish_from_repl', 'finish']`, `checked_delivery: delivery guard는 1회만 작동`

**실제 구현 코드:**
- [loop.py (L94-L104)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L94-L104) — `DELIVER_NOW / DELIVERY_REPAIR / DELIVERY_TOOLS`: 예산 임박 시 제출을 강제하는 프롬프트와 1회성 repair 턴입니다.
- [loop.py (L128-L129)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L128-L129) — `NOT_RUN / NO_TIME`: delivery 턴에서 셀 실행을 거부할 때 쓰는 메시지입니다.
- [loop.py (L139-L152)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L139-L152) — `Session`: timeout_s, max_steps, cell_timeout_s, checked_delivery, budget_hit 필드입니다.
- [loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184) — `delivery_at / time_left / partial`: delivery 시작 시점 계산과 부분 결과 복구입니다.
- [loop.py (L195-L208)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L195-L208) — `python`: 남은 시간 체크, 셀 타임아웃 클램프, browser_gone 처리입니다.
- [service.py (L130-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L130-L142) — `REMOVED (planner / loop_detection)`: 0.x 플래너와 루프 탐지 옵션을 제거했습니다.
- [worker.py (L208-L213)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L208-L213) — `CellStats.url`: URL 해시로 재방문을 집계합니다(loop detection 텔레메트리).

- 📌 **개발자 직접 근거:** loop.py L170-171 docstring: 'timeout=25 left it 2.5 s: the run ended empty' 때문에 짧은 예산에서는 delivery를 더 일찍 시작 / loop.py L99 주석: DELIVERY_REPAIR는 'bu-pi src/agent.ts:560, verbatim' / loop.py L200-201 주석: ultrafast grace를 남은 시간에서 뺀 이유('added to it, a short run(timeout=...) lost the delivery turn') / worker.py L136 주석: 'hashes of URLs this worker saw (loop detection); never leave this process'
- 🧠 **AI 코드 추론:** 에이전트가 스스로 멈추리라 기대하지 않고, 하네스가 시간을 예약해 제출 단계를 보장하는 설계입니다. / 휴리스틱 루프 탐지를 걷어내고 강한 모델의 자기 교정과 예산 상한에 의존하는 단순화 트레이드오프로 보입니다.

### [Ch.05] 일시적 모델 오류의 11회 재시도 예산 분리와 행된 셀만 죽이는 REPL 재시작
모델 요청 오류 중 레이트 리밋, 서버 오류, 연결 오류를 TRANSIENT로 분류합니다. HTTP 200 내부의 failed 코드도 TRANSIENT_FAILED_CODES로 구분해 추론 하나당 RATE_LIMIT_ATTEMPTS(11)의 예산으로 재시도하며, 이때 브라우저 세션과 도구 히스토리는 유지합니다. 셀 단위 실패는 별도로 처리합니다. 워커 서브프로세스를 kill-and-restart하되 파일, 체크포인트, 브라우저 상태는 보존하고, 모델에게 Python 변수만 잃었다고 알립니다.

**동작 흐름:**
- 모델 요청에서 예외가 발생하면 isinstance(e, TRANSIENT)로 판정하거나 failed 코드를 확인합니다.
- rate_limit_attempts를 누적합니다. SDK 재시도도 포함하며 상한은 11입니다.
- 첫 시도 이후에는 SDK 재시도를 끄고 실패한 추론만 백오프 후 재요청합니다.
- 성공하면 다음 턴은 새 예산으로 시작합니다.
- 셀이 타임아웃되면 _kill_tree로 워커 프로세스 그룹을 SIGKILL하고 재시작한 뒤 RESTARTED 메시지를 보냅니다.
- _head(path)로 부분 출력을 회수합니다.

**핵심 파라미터/상수:** `RATE_LIMIT_ATTEMPTS = 11`, `TRANSIENT = (ModelRateLimitError, ModelUnavailableError, ModelServerError, ModelConnectionError)`, `TRANSIENT_FAILED_CODES = {server_error, overloaded, request_timeout, upstream_stream_failed, model_request_failed}`, `MODEL_TIMEOUT_S = 300`, `STREAM_TIMEOUT_S = 930`, `GATEWAY_MAX_TOKENS = 16_384`, `Session.provider_retried (실행당 프로바이더 재시도 1회)`

**실제 구현 코드:**
- [loop.py (L106-L127)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127) — `RATE_LIMIT_ATTEMPTS / TRANSIENT / TRANSIENT_FAILED_CODES / MODEL_TIMEOUT_S / STREAM_TIMEOUT_S`: 일시적 오류 분류와 재시도·타임아웃 상수입니다.
- [loop.py (L159-L164)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L159-L164) — `Session (retry fields)`: sdk_attempts, prior_attempts, rate_limit_attempts, provider_retried로 예산을 추적합니다.
- [session.py (L54-L54)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L54-L54) — `RESTARTED`: 재시작 후 모델에게 무엇이 보존되었는지 알리는 메시지입니다.
- [session.py (L222-L258)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L258) — `_kill_tree / _end_worker / kill_workers`: 워커와 그 자식 프로세스를 통째로 종료합니다(POSIX는 프로세스 그룹, Windows는 job object).

- 📌 **개발자 직접 근거:** loop.py L106 주석: '0.13.14: one initial request plus ten retries, including the SDK' / loop.py L111-114 주석: HTTP 200 안의 request_timeout, upstream_stream_failed는 일시적이며 과금되지 않음 / loop.py L119-122 주석: 300초 일괄 컷이 스트리밍 중인 턴을 끊어 전액 과금됨($1.84 billed vs cost_usd $0.0074) → STREAM_TIMEOUT_S = 930 / session.py L1 docstring: 'Kill-and-restart on timeout; files and the browser survive.' / PR #6710 본문: 'Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget.'
- 🧠 **AI 코드 추론:** 인프라 계층(모델 요청 재시도)과 논리 계층(셀 실패는 모델이 max_steps 내에서 재시도, service.py REMOVED의 max_failures 안내)을 명확히 분리했습니다. / 상태를 영속 계층(파일·브라우저)과 휘발 계층(Python 변수)으로 나누어, 복구 비용을 최소화하는 체크포인트 전략입니다.
