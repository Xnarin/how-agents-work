---
repo_id: "aider"
title: "Aider"
github: "Aider-AI/aider"
commit_sha: "5dc9490bb35f9729ef2c95d00a19ccd30c26339c"
chapters: ["01", "05", "13", "04"]
---

# Aider 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [Aider-AI/aider](https://github.com/Aider-AI/aider)
- **분석 기준 커밋:** [`5dc9490bb35f`](https://github.com/Aider-AI/aider/tree/5dc9490bb35f9729ef2c95d00a19ccd30c26339c)

## 핵심 아키텍처 요약
Aider는 터미널에서 동작하는 AI 페어 프로그래밍 도구입니다. 실행 루프의 중심에는 `Coder` 클래스(base_coder.py)가 있습니다. `Coder.create`가 edit_format에 맞는 Coder 서브클래스(diff, diff-fenced, editor-diff 등)를 동적으로 선택하고, LLM 응답에서 편집 블록을 파싱해 파일에 적용한 뒤 git 커밋까지 수행합니다. 컨텍스트에는 채팅에 추가된 파일 전체와 함께, tree-sitter 태그 기반 `RepoMap`이 토큰 예산(`map_tokens`) 안에서 골라낸 저장소 요약이 들어갑니다. 편집 후에는 `Linter`가 tree-sitter와 compile, flake8로 오류를 찾아 LLM에 되돌려 주며, 이 반성(reflection) 루프는 `max_reflections = 3`회로 제한됩니다. LiteLLM 예외는 retry 가능 여부로 분류되어 처리됩니다. 비용 측면에서는 main, weak, editor 모델을 분리하고 Anthropic 프롬프트 캐싱과 cache warming을 지원합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Coder` | edit_format별 Coder 생성, 채팅 상태 관리, 반성 루프와 캐시 워밍 상태 보유 | [base_coder.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py) |
| `RepoMap` | tree-sitter 태그를 추출·캐시하고, 토큰 예산 내에서 순위화된 저장소 맵 생성 | [repomap.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py) |
| `Linter` | 편집된 파일을 tree-sitter, compile, flake8로 검사하고 TreeContext로 오류 주변 코드를 포맷팅 | [linter.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py) |
| `LiteLLMExceptions` | LiteLLM 예외를 retry 가능/불가능으로 분류하고 사용자용 설명 제공 | [exceptions.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/exceptions.py) |
| `ModelSettings / ModelInfoManager` | 모델별 edit_format, cache_control, weak/editor 모델 설정과 가격·컨텍스트 메타데이터 캐시 관리 | [models.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py) |
| `GitRepo` | aider 편집 결과를 귀속(attribution) 정보와 함께 커밋해 되돌릴 수 있는 이력 확보 | [repo.py](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repo.py) |

## 추출된 핵심 메커니즘

### [Ch.01] tree-sitter 태그 기반 RepoMap을 토큰 예산 내에서 동적으로 확장
`RepoMap.get_repo_map`은 채팅에 없는 파일들의 심볼 태그를 순위화해 `max_map_tokens` 예산 안에서 저장소 요약을 만듭니다. 채팅 파일이 하나도 없으면 `map_mul_no_files` 배수만큼 예산을 늘리되, 컨텍스트 윈도우에서 padding 4096을 뺀 값을 넘지 않게 합니다. 태그는 파일 mtime을 키로 하는 diskcache(SQLite)에 저장되며, DB 오류가 나면 캐시를 재생성하고 그래도 실패하면 dict 메모리 캐시로 전환합니다.

**동작 흐름:**
- get_repo_map(chat_files, other_files, mentioned_fnames, mentioned_idents) 호출
- max_map_tokens <= 0 이거나 other_files가 없으면 즉시 종료
- chat_files가 비어 있으면 target = min(max_map_tokens * map_mul_no_files, max_context_window - 4096)로 예산 확대
- get_ranked_tags_map으로 순위화된 맵 생성 → RecursionError 발생 시 max_map_tokens = 0으로 repo map 비활성화
- get_tags에서 mtime 비교 → cache hit이면 저장된 data 반환, miss면 get_tags_raw로 파싱 후 TAGS_CACHE에 저장
- repo_content_prefix를 앞에 붙여 반환

**핵심 파라미터/상수:** `map_tokens=1024 (Coder/RepoMap 기본값)`, `padding = 4096`, `map_mul_no_files=8 (RepoMap 생성자 기본값), --map-multiplier-no-files default=2`, `CACHE_VERSION = 3 (USING_TSL_PACK이면 4)`, `TAGS_CACHE_DIR = '.aider.tags.cache.v{CACHE_VERSION}'`, `cache_threshold = 0.95`, `--map-refresh choices: auto/always/files/manual`

**실제 구현 코드:**
- [repomap.py (L89-L101)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L89-L101) — `RepoMap.token_count`: 200자 이상 텍스트는 약 100줄을 샘플링해 토큰 수를 비례 추정
- [repomap.py (L103-L167)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L103-L167) — `RepoMap.get_repo_map`: 채팅 파일 유무에 따른 예산 확장, RecursionError 시 비활성화
- [repomap.py (L177-L222)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L177-L222) — `RepoMap.tags_cache_error / load_tags_cache`: SQLite 캐시 오류 시 캐시 디렉터리 재생성 후 검증, 실패하면 dict로 폴백
- [repomap.py (L233-L264)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L233-L264) — `RepoMap.get_tags`: mtime 일치 여부로 태그 캐시 hit/miss 판정
- [base_coder.py (L264-L279)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L264-L279) — `Coder.get_announcements`: map_tokens가 권장치의 2배를 넘으면 경고 출력

- 📌 **개발자 직접 근거:** repomap.py L122 주석: 'With no files in the chat, give a bigger view of the entire repo' / repomap.py L178 docstring: 'Handle SQLite errors by trying to recreate cache, falling back to dict if needed' / base_coder.py L273-274 경고 문구: 'Too much irrelevant code can confuse LLMs.' / base_coder.py L258: 대형 저장소(파일 1000개 초과)에는 --subtree-only와 .aiderignore 사용을 권장
- 🧠 **AI 코드 추론:** token_count를 샘플링으로 근사하는 것은, 예산에 맞는 맵을 찾기 위해 토큰 계산을 반복 호출할 때의 비용을 줄이려는 정확도-속도 트레이드오프로 보입니다. / CACHE_VERSION을 디렉터리명에 넣어 파서 백엔드(TSL pack 여부)가 바뀌면 캐시가 자동으로 분리되도록 했습니다. / 태그 캐시는 성능 최적화일 뿐 정확성 요건이 아니므로, 실패 시 예외를 던지지 않고 메모리 캐시로 계속 동작하도록 설계했습니다.

### [Ch.05] LiteLLM 예외를 retry 가능/불가능으로 선언적 분류
`EXCEPTIONS` 리스트에 LiteLLM 예외마다 `ExInfo(name, retry, description)`을 선언합니다. 로드 시점에 litellm의 모든 `*Error` 클래스가 목록에 있는지 검사해 누락을 막습니다. `get_ex_info`는 같은 예외 클래스라도 메시지 내용(boto3 누락, OpenRouter choices 오류, 402 크레딧 부족)에 따라 retry 여부를 다르게 판정합니다.

**동작 흐름:**
- LiteLLMExceptions.__init__ → _load(): dir(litellm)에서 BaseException 서브클래스인 '*Error'를 순회
- EXCEPTIONS에 없는 예외가 있으면 ValueError 발생 (litellm 업그레이드 시 누락 감지)
- 예외 발생 → get_ex_info(ex)
- APIConnectionError + 'boto3' → retry=False / 'OpenrouterException' + 'choices' → retry=True
- APIError + 'insufficient credits' + '"code":402' → retry=False
- 그 외에는 클래스 매핑의 ExInfo 반환; ContextWindowExceededError는 base_coder에서 별도 처리

**핵심 파라미터/상수:** `RETRY_TIMEOUT = 60`, `request_timeout = 600`, `ExInfo('ContextWindowExceededError', False, None)  # special case handled in base_coder`, `ExInfo('AuthenticationError', False, ...), ExInfo('RateLimitError', True, ...)`

**실제 구현 코드:**
- [exceptions.py (L6-L57)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/exceptions.py#L6-L57) — `ExInfo / EXCEPTIONS`: 예외별 retry 플래그와 사용자 메시지를 선언적으로 정의
- [exceptions.py (L60-L83)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/exceptions.py#L60-L83) — `LiteLLMExceptions._load`: litellm 예외 목록과의 동기화를 강제 검증
- [exceptions.py (L85-L113)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/exceptions.py#L85-L113) — `LiteLLMExceptions.get_ex_info`: 메시지 내용 기반 retry 판정 오버라이드
- [models.py (L26-L28)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L26-L28) — `RETRY_TIMEOUT / request_timeout`: 재시도 총 시간 상한과 요청 타임아웃

- 📌 **개발자 직접 근거:** exceptions.py L71-73 주석: BaseException으로 필터링하는 이유는 litellm.ErrorEventError처럼 이름만 Error로 끝나는 일반 클래스를 제외하기 위함 / exceptions.py L102 주석: 'Check for specific non-retryable APIError cases like insufficient credits' / exceptions.py L31 주석: ContextWindowExceededError는 'special case handled in base_coder'
- 🧠 **AI 코드 추론:** allowlist를 강제 동기화하는 방식은 의존성 업그레이드로 생기는 조용한 오분류를 '빠르게 실패'로 바꾸는 선택입니다. / 컨텍스트 초과를 재시도 대상에서 빼고 별도로 처리하는 것은, 같은 입력으로 재시도하면 반드시 다시 실패하는 논리적 오류이기 때문으로 보입니다.

### [Ch.05] tree-sitter와 compile 기반 린트 결과를 TreeContext로 포맷해 반성 루프에 피드백
`Linter.lint`는 편집된 파일을 언어별로 검사합니다. Python은 tree-sitter ERROR 노드 탐색, `compile()`, 치명적 오류만 고른 flake8을 함께 실행합니다. 오류 라인은 `TreeContext`로 상위 스코프와 함께 █ 마커로 표시해 'Fix any errors below' 메시지로 만듭니다. Coder는 이 결과를 다시 LLM에 보내 최대 `max_reflections = 3`회까지 자동 수정을 시도합니다.

**동작 흐름:**
- lint(fname) → filename_to_lang으로 언어 판별 → all_lint_cmd/언어별 cmd/basic_lint 중 선택
- py_lint: basic_lint(tree-sitter traverse_tree) + lint_python_compile + flake8_lint(fatal 코드만) 결과 병합
- 외부 cmd는 run_cmd_subprocess로 실행 → returncode 0이면 무시
- find_filenames_and_linenums로 'file:line' 패턴을 추출해 라인 번호 수집
- tree_context(rel_fname, code, lines) → loi_pad=3, mark_lois=True로 오류 주변 코드 렌더링
- '# Fix any errors below, if possible.' 메시지를 반성 입력으로 사용 (num_reflections < max_reflections)

**핵심 파라미터/상수:** `max_reflections = 3`, `auto_lint = True, auto_test = False`, `fatal = 'E9,F821,F823,F831,F406,F407,F701,F702,F704,F706'`, `TreeContext(loi_pad=3, mark_lois=True, line_number=True)`, `typescript는 basic_lint에서 제외 (#1132)`

**실제 구현 코드:**
- [linter.py (L82-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L82-L116) — `Linter.lint`: 린트 명령 선택과 결과 포맷팅
- [linter.py (L118-L168)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L118-L168) — `Linter.py_lint / flake8_lint`: 세 가지 검사 병합, 치명적 flake8 코드만 선택
- [linter.py (L201-L269)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L201-L269) — `basic_lint / tree_context / traverse_tree`: tree-sitter ERROR/missing 노드 탐지와 TreeContext 렌더링
- [base_coder.py (L97-L109)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L97-L109) — `Coder class attrs`: num_reflections, max_reflections = 3, auto_lint, lint_outcome 상태

- 📌 **개발자 직접 근거:** linter.py L202-204 docstring: 'Use tree-sitter to look for syntax errors, display them with tree context.' / linter.py L210 주석: 'Tree-sitter linter is not capable of working with typescript #1132'
- 🧠 **AI 코드 추론:** compile 트레이스백에서 '# USE TRACEBACK BELOW HERE' 마커 이전 프레임을 잘라내 aider 내부 스택을 숨기고, LLM에는 사용자 코드 관련 부분만 보여 줍니다. / 린트 피드백을 '오류 텍스트 + 구조적 코드 맥락'으로 정규화해 언어나 린터와 무관하게 동일한 반성 프롬프트 형식을 유지합니다.

### [Ch.13] 프롬프트 캐시 헤더·cache warming과 main/weak/editor 모델 분리
`ModelSettings.cache_control` 및 `caches_by_default`로 모델별 캐싱 지원 여부를 정의하고, Anthropic에는 `ANTHROPIC_BETA_HEADER`의 prompt-caching 베타를 사용합니다. `--cache-keepalive-pings`로 5분 간격 ping을 보내 캐시를 유지합니다. Coder를 전환하면 이전 Coder의 `ok_to_warm_cache`를 끕니다. 커밋 메시지와 히스토리 요약은 weak model에, 실제 편집은 editor model에 맡겨 비용을 분산하고, 가격 메타데이터는 24시간 TTL로 로컬 캐시합니다.

**동작 흐름:**
- --cache-prompts → add_cache_headers 활성화 (또는 main_model.caches_by_default)
- --cache-keepalive-pings N → cache_warming_thread가 5분 간격으로 최대 N회 ping
- Coder.create(from_coder=...) 시 from_coder.ok_to_warm_cache = False로 이전 워밍 중단
- weak_model: 커밋 메시지·채팅 요약 / editor_model + editor_edit_format: architect 모드의 편집 담당
- ModelInfoManager: ~/.aider/caches의 litellm 가격 JSON을 CACHE_TTL(24h) 동안 재사용 → 실패 시 '{}' 기록
- total_cost, total_tokens_sent/received를 Coder 전환 시에도 이월해 누적 비용 추적

**핵심 파라미터/상수:** `ANTHROPIC_BETA_HEADER = 'prompt-caching-2024-07-31,pdfs-2024-09-25'`, `cache_control: bool = False, caches_by_default: bool = False`, `--cache-keepalive-pings default=0 (5min intervals)`, `ModelInfoManager.CACHE_TTL = 60 * 60 * 24`, `OpenRouterModelManager.CACHE_TTL = 60 * 60 * 24`, `MODEL_ALIASES: 'sonnet', 'haiku', 'opus' 등`

**실제 구현 코드:**
- [models.py (L31-L31)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L31-L31) — `ANTHROPIC_BETA_HEADER`: Anthropic 프롬프트 캐싱 베타 헤더
- [models.py (L127-L150)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L127-L150) — `ModelSettings`: cache_control, weak_model_name, editor_model_name 등 모델별 설정
- [models.py (L161-L247)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) — `ModelInfoManager`: 가격·컨텍스트 메타데이터 24시간 캐시와 실패 폴백
- [args.py (L231-L243)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243) — `Cache settings`: --cache-prompts, --cache-keepalive-pings
- [args.py (L184-L205)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L184-L205) — `--weak-model / --editor-model`: 작업별 모델 라우팅 옵션
- [base_coder.py (L113-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L113-L116) — `message_cost / add_cache_headers / cache_warming_thread`: 비용 추적과 캐시 워밍 상태

- 📌 **개발자 직접 근거:** args.py L242 help: 'Number of times to ping at 5min intervals to keep prompt cache warm' / args.py L189-190 help: weak model은 'commit messages and chat history summarization'에 사용 / PR #1397 본문: 올바른 비용 계산을 위해 cache_creation_input_token_cost와 cache_read_input_token_cost 메타데이터가 필요
- 🧠 **AI 코드 추론:** Coder 전환 시 이전 인스턴스의 워밍을 끄는 것은, 더 이상 쓰이지 않는 접두부에 ping 비용이 계속 나가는 것을 막기 위한 조치로 보입니다. / 모델 메타데이터 fetch 실패 시 '{}'를 기록하는 것은, 오프라인 환경에서 매 실행마다 네트워크 타임아웃을 반복하지 않으려는 트레이드오프입니다.

### [Ch.04] 모델별 편집 포맷(edit_format) 다형성과 포맷 전환 시 히스토리 요약
도구 호출 JSON 대신 diff, diff-fenced, whole, editor-diff 등 텍스트 편집 포맷을 Coder 서브클래스로 구현하고, 모델별로 가장 잘 따르는 포맷을 `ModelSettings.edit_format`에서 기본값으로 지정합니다. 포맷이 바뀌면 이전 assistant 메시지를 그대로 두면 LLM이 옛 포맷을 모방하므로 `summarizer.summarize_all`로 히스토리를 요약합니다. 여러 코드 펜스 변형(`all_fences`)도 지원합니다.

**동작 흐름:**
- Coder.create(edit_format) → edit_format이 None이면 main_model.edit_format 사용
- coders.__all__를 순회해 edit_format이 일치하는 클래스를 인스턴스화 → 없으면 UnknownEditFormat(valid_formats)
- from_coder가 있고 포맷이 바뀌었으면 done_messages를 summarize_all로 요약 (실패하면 원본 유지 + 경고)
- 파일, 읽기 전용 파일, 커밋 해시, 비용, 토큰 통계를 새 Coder로 이월
- /chat-mode와 /model 명령은 SwitchCoder 예외로 전환을 트리거; 'code'/'ask' 전환은 요약 생략

**핵심 파라미터/상수:** `ModelSettings.edit_format: str = 'whole'`, `EditBlockFencedCoder.edit_format = 'diff-fenced'`, `EditorEditBlockCoder.edit_format = 'editor-diff'`, `EditorDiffFencedCoder.edit_format = 'editor-diff-fenced'`, `all_fences: 백틱 3개/4개, <source>, <code>, <pre>, <codeblock>, <sourcecode>`

**실제 구현 코드:**
- [base_coder.py (L77-L85)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L77-L85) — `all_fences`: 지원하는 코드 펜스 변형 목록
- [base_coder.py (L124-L201)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201) — `Coder.create`: edit_format 기반 클래스 선택, 포맷 전환 시 히스토리 요약과 상태 이월
- [commands.py (L87-L112)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L87-L112) — `Commands.cmd_model`: 모델 변경 시 기본 포맷을 쓰고 있었다면 새 모델의 기본 포맷으로 전환
- [commands.py (L191-L203)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L191-L203) — `Commands.cmd_chat_mode`: code/ask 전환 시 summarize_from_coder=False
- [args.py (L43-L54)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L43-L54) — `edit_format_choices`: 등록된 Coder 클래스에서 유효 포맷을 동적으로 수집
- [editblock_fenced_coder.py (L6-L10)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_fenced_coder.py#L6-L10) — `EditBlockFencedCoder`: fenced search/replace 포맷 서브클래스

- 📌 **개발자 직접 근거:** base_coder.py L156-159 주석: 'If the edit format changes, we can't leave old ASSISTANT messages in the chat history. The old edit format will confused the new LLM. It may try and imitate it, disobeying the system prompt.' / base_coder.py L79 주석: 백틱 4개 펜스는 'LLMs ignore and revert to triple-backtick, causing #2879' / args.py L43-45 주석: 'Dynamically gather them from the registered coder classes so the list stays in sync if new formats are added.'
- 🧠 **AI 코드 추론:** edit_format을 ACI(에이전트-컴퓨터 인터페이스)로 보고, 모델별 실증 결과를 model-settings.yml로 외부화해 코드 변경 없이 튜닝할 수 있게 했습니다. / SwitchCoder를 예외로 구현해 명령 처리 깊은 곳에서도 메인 루프로 즉시 제어권을 넘겨 Coder를 교체합니다.
