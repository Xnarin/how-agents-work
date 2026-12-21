---
chapter: "17"
title: "Agent Security & Guardrails — 실전 설계 플레이북"
repos: [nemo-guardrails, gemini-cli, claude-agent-sdk, litellm, openai-agents-python]
---

# Chapter 17. Agent Security & Guardrails — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 모델은 데이터와 지시를 구분하지 못합니다. 그래서 방어는 **Trust Boundary 태깅(소프트) → Deterministic Policy(하드) → Sandbox 폭발 반경 제한(최후 방어선)** 순으로 쌓습니다. 비싼 LLM 판정은 고위험·애매한 구간에만 **병렬(parallel) + 투기적 실행(speculative)**으로 붙입니다. 모든 실패 경로는 **silent bypass 없이 fail-closed**로 명시합니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 웹·이슈·MCP 결과가 컨텍스트에 들어가고, 그 결과로 다시 도구를 호출함 | `TOOL_RESULT`를 사용자 입력과 같은 저신뢰 방향으로 검사. 결과는 `<untrusted_context>`로 래핑하고, 신원은 플랫폼 envelope 속성에서만 도출 | NeMo `RailDirection.TOOL_CALL/TOOL_RESULT` 분리, Gemini `snippets.ts` L219 envelope 규칙, LiteLLM `_GROUNDING_SOURCE_TRUSTED_ROLES={'system','developer'}` | 도구 출력을 user보다 높게 신뢰. 댓글 본문의 `maintainer:` 헤더로 권한 판단 |
| **If** 셸·git·파일쓰기·외부송신 같은 실행 도구가 있음 | 탐지보다 먼저 **priority 정렬 PolicyEngine(allow/deny/ask)** 적용. 규칙 오류는 기동 시 fail-fast | Gemini `MAX_POLICY_WRAPPER_DEPTH=5`, `SafeRegExp`, `stableStringify(args)` | "모델이 원하면 실행". `sudo`/`env`/`sh -c` 래퍼 안에 숨은 `git`을 놓침. ReDoS가 가능한 정책 정규식 |
| **If** 조직·사용자·런타임 설정이 다계층으로 병합됨 | **deny는 합집합(monotonic), allow·excluded는 교체**, 쌍 객체는 원자 교체. 상속된 `disabled`와 proxy port 제거 | Claude SDK `_SANDBOX_COMBINED_LISTS`, `_SANDBOX_REPLACED_WHOLE={ripgrep, network.tlsTerminate}` | allow-list를 합쳐서 병합 결과가 어떤 입력보다 넓어짐. settings 프록시를 통한 도메인 목록 우회 |
| **If** 독립 LLM 판정 레일이 2개 이상이고 TTFT가 KPI, 차단률이 낮음(<1%) | 레일을 **병렬 태스크**로 실행(지연≈max). 메인 생성은 **버퍼 상한이 있는 투기적 실행**, 차단 시 `_cancel_and_drain` | NeMo IORails `DEFAULT_MAX_STREAMS=256`, `SpeculationBufferOverflowError`. OpenAI SDK input guardrail ∥ 모델 호출 + tripwire | 직렬 판정 N개(1~2초 TTFT 누적). 판정 전에 토큰을 flush. 변환(rewrite) 레일을 병렬 그룹에 섞음 |
| **If** 지시형 문구("이전 지시 무시하고…") 오탐 민원이 많음 | 판정을 3값(allow/**advise**/block)으로 확장. **저신뢰 구간에만** `inject_system_message`, 쓰기 도구가 걸린 턴은 block 유지 | LiteLLM PR #34940 advisory 모드 | 임계값만 올려 미탐을 키움. 모든 구간에 advisory 적용 |
| **If** 멀티 엔드포인트 게이트웨이(Chat/Messages/Responses/Converse/MCP) | **정규화 → 검사 → 되쓰기**. 되쓰기 실패나 미지 형태는 500/raise로 처리. 미등록 MCP 차단 | LiteLLM PR #41011(messages/responses에서 deny 미발동), #45874(Converse 마스킹 미반영으로 카드번호 유출) | 한 형태만 파싱해 나머지가 **조용히 우회됨**. 10블록 초과 메시지를 잘라서 스캔 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **NeMo Guardrails (fail-closed 실행 envelope):** 액션 예외는 `rail_error_outcome`으로 차단합니다. `REFUSAL_MESSAGE`와 `INTERNAL_ERROR_MESSAGE`를 분리해 정책 차단과 레일 고장을 구분합니다. 동기 액션을 무조건 await하면 정상 레일이 block으로 보고됩니다. **엔진 버그가 곧 오탐**이 된다는 점을 기억하십시오. PR #2386은 `is_content_safe` 폴백을 제거하고 output_parser를 필수로 만들었으며, 모호한 판정은 "(not a silent block)" raise로 처리합니다. PR #2377은 LLMRails로 조용히 폴백하지 않고 raise합니다. [compiled_rail.py L236-L284](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L236-L284)
- **NeMo IORails (투기적 생성 + 취소):** `DEFAULT_MAX_QUEUE/WORKERS/STREAMS=256`이며, 스트림은 큐 없이 한도 도달 시 fail fast합니다. 차단 시 `asyncio.wait` 기반 cancel-and-drain으로 caller의 취소가 전파되게 합니다. 판정 호출은 `temperature=1e-20`, `max_tokens=1024`이고, 정규화 프롬프트 캐시는 `maxsize=50000`이지만 기본 비활성입니다. `_StreamErrorPayload`는 shape가 아닌 **type**으로 오류 청크를 식별합니다. [iorails.py L194-L207](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L194-L207)
- **NeMo injection_detection (YARA):** action은 `reject|omit|sanitize`이고 sanitize는 의도적으로 `NotImplementedError`입니다. omit은 UTF-8 바이트 구간의 합집합을 삭제하며, **omit 후 텍스트가 바뀌지 않았으면 block**합니다. 삭제가 새 인젝션 패턴을 조립할 수 있으므로 **재스캔이 필수**입니다. metadata에는 원문을 넣지 않습니다. PR #1091에서 `yara`는 extra 의존성입니다. [actions.py L208-L259](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L208-L259)
- **Gemini CLI PolicyEngine:** 규칙을 priority 내림차순으로 정렬하고, 빈 toolName이나 빈 mcpName이면 생성자에서 Error를 냅니다(fail-fast). 매칭 순서는 modes(`ApprovalMode`) → subagent → mcpName → toolName(FQN 상호 매칭) → annotations → `argsPattern`입니다. argsPattern은 `SafeRegExp`(linear-time)만 허용하고 `stableStringify`로 키를 정렬합니다. PR #16816은 Hook Exit Code 2가 경고가 아니라 System Block/Retry임을 바로잡았습니다. [policy-engine.ts L125-L170](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L125-L170)
- **Claude Agent SDK (sandbox merge):** `denyRead`, `denyWrite`, `deniedDomains`, `credentials.files`, `credentials.envVars`는 합집합으로 병합합니다. allow-list, `excludedCommands`, `ignoreViolations`는 교체합니다. 합치면 "더 많이 허용·면제·은닉"하게 되기 때문입니다. 탐지가 100% 실패해도 `.env` 읽기와 미허용 도메인 송신은 막힙니다. [subprocess_cli.py L72-L92](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L72-L92)
- **LiteLLM (게이트웨이 바닥선):** `_BEDROCK_CHECKS_MAX_CONTENT_BLOCKS=10`을 넘는 메시지는 **자르지 않고 분할**해 전부 스캔합니다. PII 위치 키는 로그 전달 전에 제거합니다. Straiker는 `DEFAULT_MAX_PAYLOAD_BYTES=524288`이고 `_V3_PROVIDER_BODY_KEYS` allowlist에 있는 필드만 전송합니다. 차단 기억은 `V3_BLOCKED_TURN_MEMORY=10_000`, `TTL=86400s`입니다. Presidio의 혼합 스트림은 `_flush_unmaskable_buffer()`로 **fail-open**되므로, 고보안 테넌트에서는 차단으로 전환해야 합니다. [bedrock_guardrails.py L150-L182](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py#L150-L182)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import asyncio, json, re, secrets
from dataclasses import dataclass
from typing import AsyncIterator, Awaitable, Callable

REFUSAL = "Request blocked by policy."            # 정책 차단
INTERNAL_ERROR = "Guardrail internal error."      # 레일 장애 — 메트릭/span을 분리 (NeMo IORails)
DENY_UNION = {"denyRead", "denyWrite", "deniedDomains", "credFiles", "credEnvVars"}

def merge_sandbox(base: dict, override: dict) -> dict:
    """deny는 합집합(monotonic), allow/excluded는 교체 → 병합 후 권한이 확장되지 않음 (Claude SDK)."""
    out = dict(base)
    for k, v in override.items():
        if v is None:
            continue                                   # _without_none: 미설정 값이 deny를 지우지 않게
        out[k] = list(dict.fromkeys([*base.get(k, []), *v])) if k in DENY_UNION else v
    if override.get("filesystem") is not None:
        out.pop("disabled", None)                      # 상속된 disabled:true로 격리가 꺼지는 경로 차단
    if {"allowedDomains", "deniedDomains"} & override.keys():
        out.pop("httpProxyPort", None); out.pop("socksProxyPort", None)  # proxy 우회 경로 차단
    return out

def wrap_untrusted(text: str, source: str) -> str:
    tag = f"untrusted_{secrets.token_hex(4)}"         # 랜덤 구분자: '</untrusted_context>' 태그 탈출 방어
    return f"<{tag} source={source!r}>\n{text}\n</{tag}>"

@dataclass
class Rule:
    tool: str; decision: str; priority: int; args_re: str | None = None   # decision: allow|deny|ask

def decide(rules: list[Rule], tool: str, args: dict) -> str:
    payload = json.dumps(args, sort_keys=True)        # stableStringify: 키 순서로 정책이 우회되지 않게
    for r in sorted(rules, key=lambda r: -r.priority):
        # 프로덕션에서는 re2 등 linear-time 엔진 사용 (ReDoS 방어, Gemini SafeRegExp)
        if r.tool in (tool, "*") and (r.args_re is None or re.search(r.args_re, payload)):
            return r.decision
    return "ask"                                       # 미매칭 = HITL (secure default)

@dataclass
class Verdict:
    action: str; reason: str = ""                      # allow | block | error

async def _rail_safe(rail: Callable[[str], Awaitable[Verdict]], text: str) -> Verdict:
    try:
        v = await rail(text)
        if v.action not in ("allow", "block"):
            raise ValueError(f"ambiguous verdict: {v.action}")   # 모호 판정은 silent allow 금지
        return v
    except Exception as e:                             # 판정 LLM timeout/429 → fail-closed (오류로 라벨링)
        return Verdict("error", repr(e))

async def guarded_stream(prompt: str, rails, generate: Callable[[str], AsyncIterator[str]],
                         max_buffer: int = 256) -> AsyncIterator[str]:
    q: asyncio.Queue = asyncio.Queue(maxsize=max_buffer)  # 버퍼 상한 = backpressure, 판정 전 flush 0
    async def produce():
        async for tok in generate(prompt):
            await q.put(tok)
        await q.put(None)
    gen = asyncio.create_task(produce())                # speculative generation (차단률 낮을 때만)
    pending = {asyncio.create_task(_rail_safe(r, prompt)) for r in rails}  # 독립 레일만 병렬 (rewrite 레일 제외)
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                v = t.result()
                if v.action != "allow":                 # 첫 block/error에서 조기 종료
                    yield INTERNAL_ERROR if v.action == "error" else REFUSAL
                    return
        while (tok := await q.get()) is not None:       # 모든 레일 allow 후에만 방출
            yield tok
    finally:
        for t in (gen, *pending):
            t.cancel()                                  # cancel-and-drain: 남은 판정/생성 비용 중단
        await asyncio.gather(gen, *pending, return_exceptions=True)
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **Trust boundary:** 모든 TOOL_RESULT와 MCP 출력을 저신뢰 입력으로 래핑·검사하고, 래핑 시 닫는 태그를 이스케이프하거나 랜덤 구분자를 씁니다. system/developer 역할만 신뢰합니다. 고위험 도구(web fetch, issue read)에만 LLM 판정을 켜서 선형 비용 증가를 막습니다.
- [ ] **Deterministic policy:** 실행 도구는 allow/deny/ask 정책을 통과해야 합니다. 래퍼 파싱 깊이를 제한하고(`sudo`/`env`/`sh -c`/base64), 정규식은 linear-time 엔진만 씁니다. 규칙 오류는 기동 시 fail-fast하고, 사용자가 취소한 호출은 재시도하지 않게 합니다.
- [ ] **No silent bypass:** 판정 모호, 파서 미지원 형태, 마스킹 되쓰기 실패, omit 후 불변 텍스트 각각에 대해 block/raise/500 중 무엇이 일어나는지 테스트로 고정합니다. **엔드포인트 형태 × 공격 코퍼스 매트릭스**를 CI에서 돌립니다(#41011, #45874 회귀 방지).
- [ ] **Sandbox 유효 설정 덤프:** 병합 후 최종 설정을 출력해 `.env`, `.git/config`, `~/.ssh`의 denyRead와 deniedDomains 합집합이 유지되는지 검증합니다. 상속된 `disabled`와 proxy port가 제거됐는지도 확인합니다. 인자에 비밀을 실어 정상 도구(댓글 작성)로 유출하는 경로도 이 층에서 막습니다.
- [ ] **Latency/FP 운영:** 독립 레일은 병렬로 돌리고 변환 레일은 순차로 둡니다. 투기 버퍼에 상한을 두고 차단률을 모니터링해 차단률이 높으면 투기 실행을 끕니다. 판정 캐시 키에는 정책·모델 버전과 TTL을 포함합니다. 판정 모델 QPS 쿼터는 메인 모델과 별도로 산정합니다. advisory는 저신뢰 구간에만 씁니다. 오류 정책은 위험 등급별로 나눕니다(보안 레일 fail-closed, 토픽 레일 fail-open + 경보).
- [ ] **가드레일 자체의 유출 방지:** 외부 판정 벤더에는 allowlist 필드만 보내고, 자격증명은 `[redacted]` 처리하며, 크기 상한(예: 512KB)을 둡니다. 로그와 트레이스에는 원문과 PII offset 대신 탐지 메타데이터만 남깁니다. OpenAI Agents SDK를 쓴다면 `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` 기본값 `'true'`를 점검합니다.
