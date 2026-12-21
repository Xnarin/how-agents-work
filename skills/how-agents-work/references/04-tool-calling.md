---
chapter: "04"
title: "Tool Calling — 실전 설계 플레이북"
repos: [pydantic-ai, adk-python, swe-agent, aider, openmanus, openai-agents-python]
---

# Chapter 04. Tool Calling — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 도구 정의 노출은 **좁고 안정적으로** 유지합니다(Core 상시 + Long-tail 검색). 실패는 **고칠 수 있는 실패(Retry)와 고칠 수 없는 실패(Fail)로 타입을 나눠** 모델에 돌려줍니다. 그리고 **스키마 크기, 활성 도구 수, 재시도 횟수, 관찰 길이에는 모두 상한**을 둡니다. 이 세 가지를 지키면 정확도, 토큰, 캐시 사이의 균형이 무너지지 않습니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 도구가 20개 이하이고 도메인이 고정됨 | **Static Curation**: 번들 선택 + `hidden_tools`, 이름 중복은 로드 시점 `ValueError`(fail-fast) | SWE-agent: YAML Bundle 하나에서 function schema와 `command_docs`를 동시 생성(단일 진실 소스). 캐시가 가장 안정적 | 런타임 검색을 붙여 검색 턴과 캐시 변동을 비용으로 떠안기 |
| **If** MCP를 포함해 도구가 수십~수백 개이고 대부분 롱테일이며, 멀티 프로바이더 환경 | **Defer Loading + Tool Search**: Core 도구는 상시 노출, 롱테일은 `defer_loading=True`로 두고 `search_tools`로 발견 | PydanticAI PR #5143: 네이티브 tool search(Anthropic bm25/regex, OpenAI Responses)를 쓰고, 미지원이면 로컬 fallback | 질의마다 top-k를 사전 주입해 tool-def prefix가 매번 바뀌는 것. 로컬 fallback 경로에서도 캐시 무효화가 지적됨 |
| **If** 장기 세션(30턴 이상)에서 활성 도구가 단조 증가함 | **Lifecycle Cap**: `BOUNDED`(기본 5) 또는 `EPHEMERAL`(invocation 단위 만료). 방출된 자리는 `_UNLOADED_SKILL_NOTICE`로 명시 | Google ADK `SkillToolset`. `revalidate_skills=False`가 기본값으로, 캐시 안정성을 우선함 | 도구를 조용히 제거하기. 모델이 사라진 도구를 계속 호출하는 Ghost Tool Call이 발생함 |
| **If** MCP 서버가 OpenAPI 자동 생성 스키마를 노출함 | **Schema Size Hard Limit**: 직렬화 길이가 16KB를 넘으면 드롭(축약 스키마로 대체 권장)하고, 경고는 LRU로 1회만 기록 | ADK: 약 70,000자 스키마의 `$ref` 전개로 **도구 18개가 1,048,576 토큰 한도를 초과**한 실제 장애 | 도구 "개수"만 세는 것. 실제로는 크기가 먼저 터짐 |
| **If** 외부 API 도구에서 404/403 같은 확정 실패가 섞임 | **Failure Typing**: `ModelRetry`(교정 지시 첨부, 예산 차감)와 `ToolFailed`(결과만 전달, 예산 미차감)를 분리하고, 반복은 run 수준 `UsageLimits`로 제한 | PydanticAI `exceptions.py` docstring | 모든 실패에 "다시 시도하라"를 붙이기. 확정 실패를 반복하다 예산을 소진함 |
| **If** 오픈 웨이트 모델이거나 긴 인자(코드 패치)로 JSON이 자주 깨짐 | **Format-first ACI + error_code 템플릿**: 모델별 `edit_format`, 관대한 파서, 오류 코드별 교정 문구 | Aider `ModelSettings.edit_format`, SWE-agent `XMLFunctionCallingParser` (`missing_arg`, `invalid_json` 등) | 수백 줄 코드를 JSON 문자열로 이스케이프하도록 강제하기 |
| **If** 셸·컨테이너에서 임의 명령을 실행함 | **Non-interactive Env**: `PAGER=cat`과 진행 바 OFF를 0순위로 적용하고, 블록리스트는 2차 방어선으로 둠 | SWE-agent `env_variables`, `blocklist_standalone` | 블록리스트를 보안 경계로 믿기. `sh -c "vim"` 같은 형태로 우회 가능 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Google ADK:** `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024`, `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024`(LRU). 거대 스키마 하나가 요청 전체를 실패시키므로 크기에 하드 리밋을 둡니다. [mcp_tool.py L80-L93](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93)
- **Google ADK:** `_DEFAULT_MAX_ACTIVE_SKILLS = 5`, 수명주기 `PERSISTENT / BOUNDED / EPHEMERAL`, `revalidate_skills = False`. 메타 키 `_adk_skill_meta_{agent}`는 스캔 접두사 바깥에 둡니다. 무엇을 노출할지(discovery)와 얼마나 유지할지(lifecycle)를 **직교 축**으로 나눈 설계입니다. [skill_toolset.py L159-L231](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231)
- **PydanticAI:** `ToolFailed`는 "does not consume the tool's retry budget. Bound repeated failures with UsageLimits"(기본 `request_limit=50`). `RawToolArgs = str | dict`이므로 깨진 JSON을 검증 **이전** 훅에서 수선할 수 있습니다. PR #5143(defer_loading)과 PR #3611(`tool_choice: list[str]`)은 function tool에만 적용되며, Anthropic thinking 모드에서는 강제할 수 없습니다. [exceptions.py L141-L188](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188)
- **SWE-agent:** `max_requeries = 3`(형식 오류, 차단, bash 구문 오류가 같은 예산을 공유). `error_code ∈ {missing, multiple, incorrect_args, invalid_json, invalid_command, missing_arg, unexpected_arg}`. 별칭 정규화는 `execute_bash→bash`, `finish→submit`. PR #682의 교훈: 교정 루프 **안에서도** `CostLimitExceeded`가 전파되는지 확인해야 합니다. [parsing.py L225-L320](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L225-L320)
- **SWE-agent (ACI env):** `blocklist=['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`, `blocklist_standalone`(인자 없는 `python`, `bash` 등), `block_unless_regex`(r2는 `-c` 옵션 필요), `PAGER/GIT_PAGER/MANPAGER=cat`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`. [tools.py L29-L72](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72)
- **Aider:** `max_reflections = 3`. flake8은 치명 코드(`E9,F821,F823,F831,F406,F407,F701,F702,F704,F706`)만 `TreeContext(loi_pad=3)`로 피드백합니다. edit_format이 바뀌면 옛 assistant 메시지를 요약해 **모방을 차단**합니다. 4-백틱 펜스는 LLM이 무시하는 문제가 있었고(#2879), PR #3828은 파서 레이아웃 가정 버그였습니다. 따라서 fixture 기반 회귀 테스트가 필수입니다. [base_coder.py L124-L201](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201)
- **보조 근거 (링크 생략)**
  - OpenAI Agents SDK: `ToolNotFoundBehavior='return_error_to_model'`, `ToolErrorFormatterArgs.kind ∈ {approval_rejected, tool_not_found, tool_exception}`, `DEFAULT_MAX_TURNS=10`. PR #5332 이후 병렬 실행에서 형제 도구가 실패해도 accepted call/output 쌍이 보존됩니다.
  - OpenManus: `_refresh_tools_interval=5`로 added/removed를 통지하지만 changed는 로그에만 남습니다. PR #1061은 다중 MCP 지원으로 도구 수 상한을 없앴고, PR #864는 도구 설명 길이 초과에 수동으로 대응했습니다.

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import json, hashlib
from collections import OrderedDict
from dataclasses import dataclass, field

MAX_SCHEMA_CHARS = 16 * 1024          # ADK: 16KB 초과 스키마는 전체 대신 축약본만 노출
MAX_ACTIVE = 5                        # ADK BOUNDED 기본값
PER_TOOL_RETRY, GLOBAL_RETRY = 2, 3   # 2계층 예산 (PydanticAI 도구별 + SWE-agent 전역)
ALIASES = {"execute_bash": "bash"}    # 읽기 전용·의미가 명확한 별칭만 (finish→submit 같은 부작용 별칭 금지)

class Retry(Exception): ...           # 고칠 수 있음: 교정 지시 첨부, 예산 차감 (=ModelRetry)
class Fail(Exception): ...            # 확정 실패: 결과만 전달, 예산 미차감 (=ToolFailed)

@dataclass
class ToolRegistry:
    core: dict                                    # 항상 노출 → prefix 고정 → 캐시 보존
    deferred: dict                                # defer_loading 롱테일
    active: OrderedDict = field(default_factory=OrderedDict)
    retries: dict = field(default_factory=dict)
    global_retries: int = 0

    def search(self, q: str) -> list[str]:        # 실전에서는 bm25/임베딩. 설명문 품질이 리콜 상한
        hits = [n for n, t in self.deferred.items() if q.lower() in (n + t["description"]).lower()]
        for n in hits[:3]:
            self.active[n] = self.deferred[n]; self.active.move_to_end(n)
        notices = []
        while len(self.active) > MAX_ACTIVE:      # 방출 사실을 반드시 모델에 알림 (Ghost call 방지)
            gone, _ = self.active.popitem(last=False)
            notices.append(f"[unloaded] '{gone}' was unloaded; call search_tools to reload.")
        return hits[:3] + notices

    def tool_defs(self) -> list[dict]:            # 결정적 정렬 → 동일 구성이면 동일 prefix
        defs = []
        for n, t in sorted({**self.core, **self.active}.items()):
            schema = json.dumps(t["parameters"])
            if len(schema) > MAX_SCHEMA_CHARS:    # 조용히 드롭하지 말고 최상위 필드만 남김
                t = {**t, "parameters": {"type": "object",
                     "properties": {k: {} for k in t["parameters"].get("properties", {})}}}
            defs.append({"name": n, **{k: t[k] for k in ("description", "parameters")}})
        return defs + [{"name": "search_tools", "description": "Find more tools by keyword",
                        "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}}]

    def call(self, name: str, raw_args: str | dict) -> str:
        name = ALIASES.get(name, name)
        tools = {**self.core, **self.active}
        if name not in tools:                     # return_error_to_model + 대안 목록 제공
            return self._retry(name, "unknown_tool", f"Available: {sorted(tools)[:20]}")
        try:
            args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
        except json.JSONDecodeError as e:         # 부작용 도구는 자동 수선 대신 재질의
            return self._retry(name, "invalid_json", f"{e.msg} at pos {e.pos}")
        missing = [r for r in tools[name]["parameters"].get("required", []) if r not in args]
        if missing:
            return self._retry(name, "missing_arg", f"Required: {missing}")
        try:
            return truncate(str(tools[name]["fn"](**args)))
        except Retry as e: return self._retry(name, "tool_retry", str(e))
        except Fail as e:  return f"[tool_failed] {e}. Do NOT retry same args; try another approach."
        except TimeoutError: raise                # 일시 인프라 오류는 프레임워크가 백오프 처리
        except Exception:                         # 원본 스택·민감정보를 모델에 노출하지 않음
            return "[tool_failed] internal error (details logged)."

    def _retry(self, name, code, hint) -> str:
        self.retries[name] = self.retries.get(name, 0) + 1; self.global_retries += 1
        if self.retries[name] > PER_TOOL_RETRY or self.global_retries > GLOBAL_RETRY:
            raise RuntimeError(f"retry budget exhausted: {name}/{code}")  # 상위 루프 종료 조건 전파
        return f"[{code}] {hint}. Fix the call and retry."

def truncate(s: str, head: int = 2000, tail: int = 2000) -> str:   # 트레이스백 꼬리 보존
    return s if len(s) <= head + tail else f"{s[:head]}\n...({len(s)-head-tail} chars omitted)...\n{s[-tail:]}"
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **CI 정적 검증 (Fail-fast)**
  - 도구 이름 중복, `ARGUMENT_NAME_PATTERN` 일치, 필수·선택 인자 순서, 단일 스키마 크기 ≤ 16KB를 배포 전에 차단합니다.
  - 스키마, 프롬프트 문서, CLI가 **하나의 정의**에서 생성되는지 확인합니다. 드리프트를 막기 위해서입니다.
- [ ] **캐시와 토큰을 함께 관측**
  - Prompt Cache Hit Rate와 Tool-Schema Token Share를 같은 대시보드에 둡니다.
  - 동적 노출(로컬 fallback 검색, revalidate)을 켠 뒤 캐시가 붕괴하지 않았는지 확인합니다(PR #5143 리뷰 지적 사항).
- [ ] **실패 의미 분리 + 2계층 예산**
  - `Retry`와 `Fail` 타입 컨벤션을 문서화합니다.
  - 도구별 예산과 run 전역 예산(턴, 토큰, 비용)을 함께 둡니다.
  - 중첩 교정 루프 안에서도 비용 한도 예외가 전파되는지 테스트로 고정합니다(SWE-agent #682).
  - 동일 `(tool, args_hash)` 실패가 3회 반복되면 전략 전환을 강제합니다(Doom Loop 차단).
- [ ] **동적 변경과 방출을 명시적으로 통지**
  - MCP added/removed뿐 아니라 **changed**(인자 스키마 변경)도 모델에 알립니다.
  - BOUNDED 방출 시 unload notice를 남기고, 통지 메시지는 최신 1건으로 압축합니다.
- [ ] **ACI 위생**
  - 컨테이너에 `PAGER=cat`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`을 설정하고 stdin을 닫습니다. 타임아웃 메시지에는 "interactive command?" 힌트를 넣습니다.
  - 관찰 절단은 head+tail 방식으로 하고, 프레임워크 내부 스택은 제거합니다.
  - 편집 포맷이나 모델을 전환할 때 옛 포맷의 assistant 메시지를 요약합니다.
  - 병렬 호출에서는 accepted 결과를 보존하고, 부작용 도구에는 멱등 키를 붙입니다(PR #5332).
