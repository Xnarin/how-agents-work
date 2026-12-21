---
chapter: "12"
title: "Observability — 실전 설계 플레이북"
repos: [phoenix, pydantic-ai, langfuse, adk-python, openai-agents-python]
---

# Chapter 12. Observability — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 질의 DSL과 백엔드보다 **클라이언트 런타임 경계의 트리 무결성(Tree Integrity)** 을 먼저 지킨다. 그 위에 **식별자 이중화(Link + Attribute)**, **fail-closed 콘텐츠 정책**, **원본 보존 수집**, **트레이스 단위 질의 + 온라인 평가**를 층별로 쌓는다. 관측은 실행을 깨면 안 되므로(*"untraced rather than broken"*) 관측이 조용히 실패하는 지점은 별도 지표(커버리지·신선도·orphan 비율)로 감시한다.

**진단 순서 (투자 우선순위):** `Tree Integrity → Identity/Policy → Ingestion(보존·신선도) → Query DSL → Online Eval`
오염된 트리 위에서는 어떤 질의 DSL을 써도 잘못된 답이 나온다. 수집 측은 클라이언트가 잘못 연결한 parent를 **교정할 수 없다**.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 에이전트가 async generator로 이벤트를 `yield`하는 스트리밍 구조이거나, "느린 스팬의 부모가 이미 끝난 스팬"이라는 증상이 있음 | **Context-as-Value + per-step attach/detach** (`__anext__`마다 attach/detach를 한 쌍으로 묶고, `aclose`/예외 전달도 스코프 Context 안에서 실행) | ADK `stream_in_scope`: `context_api.detach`는 예외 없이 "Failed to detach context" 로그만 남김 → 이후 모든 스팬이 끝난 스팬에 매달림 | `with start_as_current_span()` 안에서 yield, attach 토큰을 yield 너머로 보유 |
| **If** 서브에이전트가 별도 프로세스·큐·Temporal activity로 넘어가 parent 링크가 끊길 수 있음 | **Baggage Identity Duplication**: `gen_ai.agent.call.id`, `gen_ai.conversation.id`, root conversation ID를 모든 span 속성에 복사 + **Replay-safe provider** | PydanticAI `_agent_run_baggage`, `pydantic_ai.root_conversation_id`, `ReplaySafeSDKTracerProvider` | 트리 링크 하나에만 의존, replay 때 span 중복 생성, Temporal provider를 직접 설치(`force_flush`가 조용히 export를 건너뜀) |
| **If** PII 규제가 있거나 스트림 중단이 잦음 | **Span-bound fail-closed ContentPolicy**: 정책의 span ID가 현재 span과 일치할 때만 콘텐츠를 기록. 프롬프트 동의와 HTTP 바디 동의는 분리 | PydanticAI `ContentPolicy`, ADK `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` / `ADK_CAPTURE_MCP_HTTP_BODIES`(기본 off) | 전역 플래그 하나로 관리, `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` 기본값 `'true'`를 그대로 사용 |
| **If** 플랫폼 서버가 직접 LLM을 호출함(playground, judge, 실험) | **Dedicated TracerProvider + `detached_otel_context` + 버퍼 후 동기 DB 저장**. APM 플레인과 LLM 플레인을 분리 | Phoenix `Tracer`(`max_span_attributes=100_000`), `_ProviderSpanRegistry`, `BaseInstrumentor` 전역 싱글턴은 쓰지 않음 | 서버 APM span(HTTP·DB)이 에이전트 트레이스에 섞이는 구성, 전역 instrumentor의 `uninstrument()` |
| **If** 여러 팀·언어의 트레이스를 통합해야 하고 유실은 허용되지 않음 | **Raw-first Ingestion**: OTLP 원본을 S3에 저장 → 큐 → append-only 저장. OTel 스팬은 불변이므로 dedup 생략 | Langfuse `OtelIngestionProcessor` → Redis → ClickHouse, `parent_observation_id`, `immutableEntityKeys` | 원본을 남기지 않는 동기 변환(변환 버그가 나면 하필 장애 트레이스가 사라짐) |
| **If** "에러 스팬 2개 이상 + 비용 초과" 같은 트레이스 형태 질의와 프롬프트 버전별 품질 비교가 필요함 | **Trace-level DSL + Span 즉시 평가 + Session quiet-period 평가**. 평가하지 않은 사유도 상태로 기록 | Phoenix PR #14973(`error_count`, `total_cost`, `any(...)`), `EvalWorkStatus` 10개 상태, `DEFAULT_EVALUATION_DELAY_SECONDS = 300` | 스팬 단위 검색만 제공, 평가 커버리지 붕괴를 관측하지 않음 |

- **조합 정답 (대부분의 프로덕션):** 클라이언트 = ADK 패턴 + PydanticAI 패턴(무결성·식별자·정책), 수집 = Langfuse 패턴(보존·재처리), 질의/평가 = Phoenix 패턴.
- **롤백 결정 창이 5분 미만이면:** 세션 평가 delay(300s)가 결정 창보다 길어진다. 첫 신호는 span 즉시 평가로 잡고, freshness p95를 SLO로 관리한다.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **ADK (adk-python):** OTel 컨텍스트는 attach하지 않고 **값으로만** 보관한다. drive마다 `attach → await → active_ctx 갱신 → detach` 순서로 처리하고, 소비자 쪽 예외는 `pending`에 담았다가 `athrow`로 전달한다. 기타 상수: `_SESSION_IDLE_TTL_SECONDS = 900.0`, httpx2 조합은 *"untraced rather than broken"*. 교훈: 이 버그는 같은 Task에서 끝까지 순회하는 단위 테스트에서는 재현되지 않는다. [코드 링크](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189)
- **PydanticAI:** `DEFAULT_INSTRUMENTATION_VERSION = 5`. baggage 키는 GenAI semconv를 그대로 쓴다. `TOKEN_HISTOGRAM_BOUNDARIES`는 4배수 지수 버킷(1 → 67108864)이다. 계측은 PR #4640의 Capability 위에 구성된다. 교훈: 중단된 스트리밍 run은 다른 Context에서 finalize되어 `reset`이 실패하므로 **reset 대신 plain set**으로 정책을 복원한다. [코드 링크](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218)
- **Phoenix (Tracer):** 작업 단위 전용 provider에 `SpanLimits(max_span_attributes=100_000)`(기본 128이면 긴 대화 이력이 evict됨)와 `shutdown_on_exit=False`를 설정한다. `ExperimentRun.trace_id` 조인으로 실험별 비용을 SUM한다. 교훈: 누적 카운트가 버퍼 기준이므로 **한 트레이스를 여러 `get_db_traces` 호출로 나누지 말 것**. DSL은 PR #2911에서 SQL로 옮기며 `latency_ms` 계산 필드와 캐스팅을 도입했지만, SQLite `LIKE` 대소문자 차이가 남아 있다. [코드 링크](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185)
- **Phoenix (Online Eval):** `DEFAULT_EVALUATION_DELAY_SECONDS = 300`, `MINIMUM_EVALUATION_DELAY_SECONDS = 10`. span은 delay 0으로 즉시 평가한다. 세션 hydration은 최대 1,000 트레이스. PR #14460은 liveness 쓰기를 savepoint로 격리해 스팬이 롤백되지 않게 했고, 평가자 구현 버전을 fingerprint에 넣었다. PR #14467은 수집 비용을 측정해 최악 약 1%로 보고했다. PR #14501은 SPAN/SESSION이 같은 claim-to-terminal 경로를 쓰게 했다. 한계: 재평가(#14903)와 TRACE 타겟은 아직 미지원. [코드 링크](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243)
- **Langfuse:** S3 원본 저장 후 큐에 발행한다. 직접 쓰기 판정은 `ingestion-version >= 4` 헤더 또는 SDK 버전(python `>=4.0.0`, js `>=5.0.0`)으로 하고, `dual` 경로를 타면 **최대 약 10분** 늦게 보인다. `ORG_CREATED_AT_CACHE_TTL_MS = 60*60*1000`, 캐시 최대 10,000건, 날짜 파싱이 NaN이면 기존 경로로 후퇴한다. 기타: `SKIP_TRACE_SIZE_CHECK_BELOW_BYTES = 16_000_000`. PR #13033은 관측 수가 350개를 넘으면 대용량 필드를 생략한다. judge 트레이스는 `langfuse-` 환경 접두사로 격리해 평가 무한 루프를 막는다. [코드 링크](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L62-L126)
- **OpenAI Agents SDK:** `DEFAULT_MAX_TURNS = 10`. `include_task_and_turn_spans`는 생략하면 True이고, Codex 확장은 `SPAN_TRIM_KEYS`에 해당하는 필드를 `span_data_max_chars = 8192`로 자른다. `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`는 기본 `'true'`이므로 **프로덕션에서는 반드시 false**로 둔다. PR #5513: 프로세서 실패는 delivery loss로만 보고하고 에이전트 결과는 보존한다. 애플리케이션 OTel 컨텍스트로의 자동 부모 연결은 보류 상태이므로 trace_id를 수동으로 전파해야 한다. [코드 링크](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

ADK의 per-step attach/detach, PydanticAI의 baggage 이중화와 span-bound fail-closed 정책, ADK의 `_recording_span` 에러 기록을 결합한 패턴이다.

```python
import contextvars
from dataclasses import dataclass
from typing import AsyncIterator, Callable, TypeVar
from opentelemetry import baggage, context as otel_ctx, trace
from opentelemetry.trace import Span, StatusCode

T = TypeVar("T")
tracer = trace.get_tracer("agent")

@dataclass(frozen=True)
class ContentPolicy:          # fail-closed: 특정 span에만 유효
    span_id: int
    include_content: bool

_policy: contextvars.ContextVar[ContentPolicy | None] = contextvars.ContextVar("policy", default=None)

def open_model_span(name: str, include_content: bool) -> Span:
    span = tracer.start_span(name)
    # 복원은 reset이 아닌 plain set (중단 스트림은 다른 Context에서 finalize됨)
    _policy.set(ContentPolicy(span.get_span_context().span_id, include_content))
    return span

def may_capture(span: Span) -> bool:
    p = _policy.get()        # 정책 불일치·종료된 span → 기록하지 않음 (유출보다 누락이 낫다)
    return bool(p and p.include_content and span.is_recording()
                and p.span_id == span.get_span_context().span_id)

async def stream_in_scope(name: str, make_inner: Callable[[], AsyncIterator[T]],
                          *, run_id: str, conv_id: str, root_conv_id: str) -> AsyncIterator[T]:
    ctx = baggage.set_baggage("gen_ai.agent.call.id", run_id)
    ctx = baggage.set_baggage("gen_ai.conversation.id", conv_id, context=ctx)
    span = tracer.start_span(name, context=ctx)
    for k, v in {"gen_ai.agent.call.id": run_id, "gen_ai.conversation.id": conv_id,
                 "app.root_conversation_id": root_conv_id}.items():
        span.set_attribute(k, v)   # 링크가 끊겨도 속성 조인으로 재결합 (구조 + 소속 이중화)
    active = trace.set_span_in_context(span, ctx)   # 값으로만 보관, attach하지 않음
    inner, pending = make_inner(), None
    try:
        while True:
            token = otel_ctx.attach(active)          # 한 스텝 = 자기 완결적 attach/detach 쌍
            try:
                if pending is None:
                    item = await inner.__anext__()
                else:
                    exc, pending = pending, None
                    item = await inner.athrow(exc)   # 내부 finally가 스코프 Context에서 실행됨
                active = otel_ctx.get_current()      # 내부에서 바뀐 컨텍스트를 다음 스텝으로 운반
            except StopAsyncIteration:
                break
            finally:
                otel_ctx.detach(token)               # yield 이전에 반드시 detach
            try:
                yield item                           # 토큰을 들지 않은 채 yield
            except GeneratorExit:
                raise                                # 소비자 disconnect → finally에서 정리
            except BaseException as e:
                pending = e                          # 소비자 예외는 다음 drive에서 athrow로 전달
    except BaseException as e:
        span.record_exception(e)
        span.set_attribute("error.type", type(e).__name__)
        span.set_status(StatusCode.ERROR)
        raise
    finally:
        token = otel_ctx.attach(active)              # aclose도 스코프 안에서 실행 → 정리 span의 부모 보존
        try:
            await inner.aclose()
        finally:
            otel_ctx.detach(token)
            span.end()                               # 취소·중단 경로에서도 span 종료와 flush 보장
```

**적용 시 주의:**
- 커스텀 도구가 직접 `context.attach`를 호출하면 이 래퍼로도 막을 수 없다. 린트 규칙이나 리뷰 규칙으로 보완한다.
- `run_in_executor`나 multiprocessing으로 넘어가는 도구에는 `traceparent`와 baggage를 명시적으로 직렬화해 전달한다.
- 신뢰 경계를 넘는 외부 HTTP 호출에서는 baggage를 제거하거나 allowlist로 거른다(헤더로 유출됨).

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **트리 무결성 SLO:** Orphan Span Rate와 Wrong-Parent Rate(부모 `end_time` 이후에 시작한 span)를 상시 대시보드로 둔다. "Failed to detach context" 로그를 경보로 등록한다. 클라이언트 disconnect 장애 주입 테스트를 CI에 포함한다.
- [ ] **플레인 분리:** LLM 관측 provider를 서비스 APM provider와 분리한다(전용 provider, 리소스 속성, 앰비언트 Context 차단). 전역 `BaseInstrumentor`와 전역 플래그는 쓰지 않는다.
- [ ] **PII fail-closed:** `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA=false`로 둔다. 콘텐츠 캡처는 span-bound 정책으로 관리하고, MCP·HTTP 바디는 별도 동의 플래그(기본 off)로 분리한다. 스트림 중단 직후 다음 요청에서 누출이 없는지 DLP로 검증한다.
- [ ] **복원 가능성:** 모든 span에 run ID, conversation ID, root conversation ID, **프롬프트 버전·모델·평가자 버전**을 속성으로 남긴다. Temporal을 쓴다면 replay 중 span 억제와 `force_flush` 동작을 검증한다.
- [ ] **수집 보존·신선도:** OTLP 원본을 보존하고 재처리 잡을 준비한다. 경로별 freshness p95를 SLO로 두고, 롤백 결정 창을 넘으면 장애로 취급한다.
- [ ] **속성 한도·절단:** 기본 한도 128에서 대화 이력이 evict되는지 확인한다. 대용량 필드의 절단 길이(예: 8192)를 진단 충분성과 비용·PII 안전성 두 기준으로 정한다. p99 오버헤드가 3%를 넘으면 속성 기록을 이벤트나 외부 저장 참조로 전환한다.
- [ ] **관측의 관측:** `EvalWorkStatus` 분포(`DONE / SAMPLED_OUT / CONTENT_LOST / EXPIRED`)로 평가 커버리지를 본다. 익스포터 delivery loss를 측정하고, 세션 evaluate-once 때문에 장시간 상담 세션의 후반부가 과소 집계되는 점을 보정한다.
