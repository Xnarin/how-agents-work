---
repo_id: "langfuse"
title: "Langfuse"
github: "langfuse/langfuse"
commit_sha: "e0b416bccfdd68e3287a3d529816338a340502b1"
chapters: ["12", "11", "13"]
---

# Langfuse 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [langfuse/langfuse](https://github.com/langfuse/langfuse)
- **분석 기준 커밋:** [`e0b416bccfdd`](https://github.com/langfuse/langfuse/tree/e0b416bccfdd68e3287a3d529816338a340502b1)

## 핵심 아키텍처 요약
Langfuse는 LLM 애플리케이션의 관측성·평가·비용 추적을 위한 오픈소스 플랫폼으로, OpenTelemetry 기반 스팬 수집 → Redis 큐 → ClickHouse 영속화의 비동기 파이프라인을 핵심 실행 루프로 사용한다. 트레이스/스팬/스코어는 ClickHouse에 append-only로 저장되며, 최신 이벤트를 LIMIT 1 BY id 패턴으로 병합해 불변 스팬 모델을 구현한다. LLM-as-a-Judge 평가는 TraceQueue → EvalExecutionQueue → LLM 호출 → Score 저장의 독립 파이프라인으로 처리되며, 내부 평가 트레이스는 'langfuse-' 환경 접두사로 격리해 무한 평가 루프를 방지한다. 토큰·비용 집계는 Anthropic/OpenAI 각각의 캐시 TTL별 세분화 스키마를 통해 프롬프트 캐시 적중률까지 추적한다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `OtelIngestionProcessor` | OTLP 스팬 배치를 Langfuse 내부 이벤트 타입으로 변환하고 S3 + Redis 큐에 발행하는 OTel 어댑터 | [OtelIngestionProcessor.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/otel/OtelIngestionProcessor.ts) |
| `IngestionService` | Redis 큐에서 소비한 이벤트를 ClickHouse에 병합·기록하는 워커 서비스 (트레이스/스팬/스코어 upsert) | [index.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/services/IngestionService/index.ts) |
| `evalService` | 트레이스/데이터셋 이벤트를 수신해 LLM-as-a-Judge 및 코드 기반 평가 잡을 생성·실행하는 평가 오케스트레이터 | [evalService.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts) |
| `events.ts (repository)` | ClickHouse 이벤트 테이블에 대한 복합 쿼리 빌더 — 트레이스 집계, 스코어 필터 푸시다운, 비용 합산 등 담당 | [events.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/events.ts) |
| `ingestion/types.ts` | Usage/CostDetails Zod 스키마 정의 — OpenAI·Anthropic 캐시 TTL별 토큰 세분화 변환 로직 포함 | [types.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts) |
| `internalTraceOtelWriter` | 내부 평가·실험 실행 결과를 OTel 스팬으로 직렬화해 공개 ingestion 파이프라인에 주입하는 내부 트레이스 발행자 | [internalTraceOtelWriter.ts](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/otel/internalTraceOtelWriter.ts) |

## 추출된 핵심 메커니즘

### [Ch.12] OTel 스팬을 Langfuse 트레이스 트리로 변환하는 계층적 ingestion 파이프라인
OTLP 스팬 배치는 OtelIngestionProcessor가 수신해 S3에 원본을 저장하고 Redis OtelIngestionQueue에 발행한다. 워커는 큐를 소비해 IngestionService.mergeAndWrite()로 트레이스/스팬/스코어를 ClickHouse에 append-only로 기록하며, parent_observation_id 필드로 중첩 트리를 구성한다. OTel 프로젝트는 immutable 스팬 모델을 사용해 'LIMIT 1 BY id' 중복 제거를 건너뛰어 쿼리 성능을 높인다.

**동작 흐름:**
- OTLP POST → OtelIngestionProcessor.publishToOtelIngestionQueue() → S3 원본 저장 + Redis OtelIngestionQueue 발행
- otelIngestionQueue 워커 → prepareOtelBatch() → OtelIngestionProcessor 변환 (ResourceSpan → IngestionEventType[])
- IngestionService.mergeAndWrite() → eventType 분기 (trace/observation/score) → ClickhouseWriter.addToQueue()
- getObservationsForTrace() 쿼리 시 shouldSkipObservationsFinal(projectId) 확인 → OTel 프로젝트는 dedup ORDER BY/LIMIT 1 BY 생략

**핵심 파라미터/상수:** `SKIP_TRACE_SIZE_CHECK_BELOW_BYTES = 16_000_000 (소형 배치 크기 검사 생략 임계값)`, `LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES (트레이스 관측 페이로드 크기 제한)`, `TRACE_TO_OBSERVATIONS_INTERVAL (타임스탬프 기반 관측 조회 범위)`, `immutableEntityKeys: Traces=['id','project_id','timestamp','created_at','environment'] (불변 필드 목록)`

**실제 구현 코드:**
- [otelIngestionQueue.ts (L62-L126)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L62-L126) — `checkHeaderBasedDirectWrite`: SDK 버전(python>=4.0.0, javascript>=5.0.0) 또는 ingestion-version>=4 헤더로 direct events-table 쓰기 경로 결정
- [observations.ts (L164-L216)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/observations.ts#L164-L216) — `getObservationsForTrace`: OTel 프로젝트는 shouldSkipObservationsFinal()로 dedup ORDER BY/LIMIT 1 BY 생략해 쿼리 최적화
- [index.ts (L127-L176)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/services/IngestionService/index.ts#L127-L176) — `immutableEntityKeys`: 트레이스/스팬/스코어의 불변 필드 목록 — 후속 이벤트가 이 필드를 덮어쓰지 못하도록 병합 시 보호

- 📌 **개발자 직접 근거:** observations.ts L175: 'OTel projects use immutable spans - no need for deduplication' 주석 / otelIngestionQueue.ts L77-L84: 'Legacy media processing follows legacy persistence, independently of whether the same batch also qualifies for a direct events-table write' 주석
- 🧠 **AI 코드 추론:** append-only ClickHouse 모델 + LIMIT 1 BY 패턴은 분산 환경에서 순서 보장 없이 이벤트를 수신해도 최신 상태를 재구성할 수 있게 하는 CRDT 유사 설계 / dual-write 경로(레거시+events 테이블)는 무중단 마이그레이션을 위한 점진적 롤아웃 전략으로, 조직 생성일 기반 cutoff로 코호트를 분리

### [Ch.11] LLM-as-a-Judge와 코드 기반 평가를 격리된 내부 환경에서 실행하는 이중 평가 파이프라인
evalService.createEvalJobs()는 TraceQueue/DatasetRunItemUpsert/CreateEvalQueue 세 가지 이벤트 소스를 통합 처리하며, 템플릿 타입(LLM vs CODE)에 따라 별도 실행 큐로 라우팅한다. 내부 평가 트레이스는 반드시 'langfuse-' 접두사 환경을 사용해야 하며, 이를 통해 평가 결과가 다시 평가를 트리거하는 무한 루프를 차단한다. 평가 완료 후 스코어는 completeEvalExecution()을 통해 공유 경로로 ClickHouse에 저장된다.

**동작 흐름:**
- 트레이스 ingestion 완료 → TraceUpsertQueue 발행 → createEvalJobs() 호출
- isInternalEvalEnvironment() 검사 → 'langfuse-' 환경이면 평가 잡 생성 차단 (무한 루프 방지)
- EvalTemplateType 분기: LLM → executeLlmEvaluator(), CODE → 코드 eval 디스패처(Local/Lambda)
- 평가 결과 → completeEvalExecution() → scoreRecordInsertSchema 검증 → ClickHouse scores 테이블 기록
- 내부 평가 실행 트레이스 → createAiSdkTelemetryCapture() → publishInternalOtelSpans() → 동일 ingestion 파이프라인

**핵심 파라미터/상수:** `LangfuseInternalTraceEnvironment.LLMJudge / .CodeEval (내부 환경 enum 값)`, `isLangfuseInternal: true (내부 ingestion 플래그 — 'langfuse-' 환경 접두사 보존)`, `JobTimeScope: 'NEW' | 'EXISTING' (라이브 vs 히스토리컬 배치 평가 구분)`

**실제 구현 코드:**
- [evalService.ts (L105-L156)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts#L105-L156) — `createEvalJobs`: 세 가지 이벤트 소스 통합, 평가 잡 생성 플로우 다이어그램 포함 — TraceQueue/DatasetRunItemUpsert/CreateEvalQueue 분기
- [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128) — `createAiSdkTelemetryCapture`: 'langfuse-' 환경 접두사 검사로 무한 평가 루프 방지 — AI 피처 트레이스는 예외 처리
- [ObservationDetailViewHeader.tsx (L115-L127)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/traces/components/ObservationDetailView/components/ObservationDetailViewHeader/ObservationDetailViewHeader.tsx#L115-L127) — `isEvaluatorExecution`: LLMJudge/CodeEval 환경 관측에 evaluator 링크 표시 — 평가 실행 트레이스를 UI에서 식별

- 📌 **개발자 직접 근거:** telemetry.ts L102-L104: 'Safeguard: All internal traces must use LangfuseInternalTraceEnvironment enum values / This prevents infinite eval loops (user trace → eval → eval trace → another eval)' 주석 / OtelIngestionProcessorConfig L136-L142: 'Marks Langfuse-internal telemetry (e.g. LLM-as-a-judge / prompt-experiment executions). Propagated through the ingestion queue so the consumer parses these events with the internal ingestion schema, preserving the reserved langfuse- environment prefix' 주석
- 🧠 **AI 코드 추론:** 내부 평가 트레이스를 동일 OTel ingestion 파이프라인으로 처리하는 설계는 평가 인프라 자체의 비용·지연·오류를 동일한 관측성 도구로 모니터링할 수 있게 하는 자기 참조적 관측성 패턴 / isLangfuseInternal 플래그가 큐 메시지에 전파되는 방식은 분산 컨텍스트 전파(W3C TraceContext)와 유사한 메타데이터 전파 패턴

### [Ch.13] Anthropic/OpenAI 캐시 TTL별 토큰을 세분화 집계해 프롬프트 캐시 비용을 정밀 추적
ingestion/types.ts의 Usage 스키마는 Anthropic의 cache_creation(5분/1시간 TTL)과 OpenAI의 cache_write_tokens_details(30분/12시간 TTL)를 각각 별도 키로 분리 저장한다. 분리된 토큰은 중복 집계를 방지하기 위해 원본 aggregate 키에서 차감되며, 각 TTL 구간별로 다른 단가를 적용해 정확한 캐시 쓰기 비용을 계산한다. ClickHouse의 provided_usage_details/cost_details 맵 컬럼에 저장되어 sumMapValuesWhereKeyContains() 함수로 집계된다.

**동작 흐름:**
- LLM 응답 usage 수신 → OpenAICompletionUsageSchema 또는 RawUsageDetails Zod 파싱
- splitAnthropicCacheCreation(): cache_creation.ephemeral_5m_input_tokens → 'input_cache_creation_5m', ephemeral_1h_input_tokens → 'input_cache_creation_1h'로 분리
- splitOpenAICacheWriteDetails(): cache_write_tokens_details.ttl_30m_tokens → 'input_cache_write_30m_tokens', ttl_12h_tokens → 'input_cache_write_12h_tokens'로 분리
- 분리된 토큰 수를 원본 aggregate 키(cache_creation_input_tokens/input_cache_write_tokens)에서 차감해 중복 방지
- calculateModelUsageCosts() → matchPricingTier() → TTL별 단가 적용 → ClickHouse cost_details 맵에 저장

**핵심 파라미터/상수:** `'input_cache_creation_5m' / 'input_cache_creation_1h' (Anthropic 캐시 쓰기 TTL별 키)`, `'input_cache_write_30m_tokens' / 'input_cache_write_12h_tokens' (OpenAI 캐시 쓰기 TTL별 키)`, `AI_GATEWAY_COST_SOURCE_METADATA_KEY = 'langfuse.gateway.cost.source' (게이트웨이 계산 비용 출처 마커)`, `AI_GATEWAY_COST_SOURCE_CALCULATED = 'calculated' (게이트웨이가 모델 가격으로 계산한 비용 표시)`

**실제 구현 코드:**
- [types.ts (L118-L152)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152) — `splitAnthropicCacheCreation`: Anthropic cache_creation을 5분/1시간 TTL별로 분리, aggregate 키에서 차감해 중복 방지
- [types.ts (L154-L192)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L154-L192) — `splitOpenAICacheWriteDetails`: OpenAI cache_write_tokens_details를 30분/12시간 TTL별로 분리, input 토큰 수에서도 차감
- [OtelIngestionProcessor.ts (L72-L88)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/otel/OtelIngestionProcessor.ts#L72-L88) — `AI_GATEWAY_COST_SOURCE_METADATA_KEY`: AI 게이트웨이가 모델 가격으로 계산한 비용임을 메타데이터로 마킹 — ingestion 시 신뢰 여부 결정에 사용

- 📌 **개발자 직접 근거:** types.ts L118-L123: 'Native Anthropic usage nests cache writes by TTL under cache_creation. The 5-minute and 1-hour writes are priced differently, so they are stored as input_cache_creation_5m / input_cache_creation_1h; the aggregate cache_creation_input_tokens keeps only the unattributed remainder so no write is priced twice' 주석 / types.ts L154-L158: 'OpenAI nests cache writes by TTL under cache_write_tokens_details. Store the 30-minute and 12-hour writes as input_cache_write_30m_tokens / input_cache_write_12h_tokens; the aggregate input_cache_write_tokens keeps only the unattributed remainder so no write is counted or priced twice' 주석
- 🧠 **AI 코드 추론:** TTL별 캐시 비용 분리는 단순 비용 추적을 넘어 캐시 전략 최적화(짧은 TTL vs 긴 TTL 선택)를 데이터 기반으로 결정할 수 있게 하는 설계 / OpenAITokenDetailsSchema가 z.record(z.string(), z.unknown())로 느슨하게 정의된 것은 프로바이더 API 변경에 대한 방어적 파싱 전략

### [Ch.12] 조직 생성일 기반 OTel direct-write 라우팅으로 신규 사용자의 지연 없는 첫 경험 보장
otelIngestionQueue 워커는 OTLP 배치를 수신할 때 SDK 버전 헤더, 계측 스코프 이름, 조직 생성일 세 가지 신호를 조합해 dual-write(레거시+events 테이블) 또는 direct-write(events 테이블만) 경로를 결정한다. 특히 LANGFUSE_MIGRATION_V4_OTEL_DIRECT_WRITE_ORG_CREATED_CUTOFF 날짜 이후 가입한 조직은 SDK 헤더 없이도 direct-write로 라우팅되어 ~10분 지연 없이 즉시 데이터를 확인할 수 있다. 조직 생성일은 TTL 1시간, 최대 10,000개의 로컬 캐시로 Postgres 조회를 최소화한다.

**동작 흐름:**
- OTLP 배치 수신 → checkHeaderBasedDirectWrite() 검사 (ingestion-version>=4 또는 python>=4.0.0/javascript>=5.0.0)
- 헤더 미충족 시 → isOtelDirectWriteOrgCutoffConfigured() 확인 (Cloud 전용, cutoff 날짜 설정 필요)
- batchContainsLangfuseScope() → Langfuse SDK 스코프 포함 여부 스캔 (SDK 트래픽이면 기존 경로 유지)
- isProjectOrgPastOtelDirectWriteCutoff() → orgCreatedAtCache 조회 (miss 시 Postgres 인덱스 읽기)
- isOrgPastOtelDirectWriteCutoff() → orgCreatedAt >= cutoff이면 direct_org_cutoff 경로 선택

**핵심 파라미터/상수:** `ORG_CREATED_AT_CACHE_TTL_MS = 60 * 60 * 1000 (조직 생성일 캐시 TTL: 1시간)`, `orgCreatedAtCache max = 10_000 (최대 캐시 항목 수)`, `LANGFUSE_MIGRATION_V4_OTEL_DIRECT_WRITE_ORG_CREATED_CUTOFF (ISO 날짜, Cloud 전용)`, `OtelWritePath: 'dual' | 'direct_header' | 'direct_env' | 'direct_scope' | 'direct_org_cutoff'`

**실제 구현 코드:**
- [otelIngestionQueue.ts (L213-L263)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L213-L263) — `isOrgPastOtelDirectWriteCutoff`: 조직 생성일과 cutoff 날짜 비교 — NaN 비교는 false로 처리해 파싱 실패 시 기존 경로 유지
- [otelIngestionQueue.ts (L230-L242)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L230-L242) — `orgCreatedAtCache`: TTL 1시간, max 10,000 로컬 캐시 — 조직 생성일 Postgres 조회 최소화
- [otelIngestionQueue.ts (L172-L190)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L172-L190) — `batchContainsLangfuseScope`: 배치 내 모든 resourceSpan의 scopeSpans를 스캔해 Langfuse SDK 스코프 존재 여부 확인 — 컬렉터 포워딩 혼합 배치 처리

- 📌 **개발자 직접 근거:** otelIngestionQueue.ts L192-L211: 'Organizations created on or after the cutoff are past the point where the v4 preview is force-enabled and cannot be switched off, so the events table is the only surface they read. Without x-langfuse-ingestion-version: 4 their OTLP traffic would take the dual-write path and appear with up to ~10 minutes of delay — a broken first experience' 주석 / otelIngestionQueue.ts L230-L235: 'An organization's signup date never changes, and the project → organization mapping changes only through the rare projects.transfer mutation — a stale entry then self-corrects within the TTL, which is acceptable for a routing hint whose destinations both land the data' 주석
- 🧠 **AI 코드 추론:** 세 가지 라우팅 신호(헤더, 스코프, 조직 날짜)의 우선순위 체계는 SDK 채택률이 낮은 초기 단계에서도 사용자 경험을 보장하는 점진적 마이그레이션 전략 / 양쪽 경로 모두 데이터가 도달한다는 전제 하에 캐시 stale을 허용하는 설계는 라우팅 정확도보다 가용성을 우선시하는 트레이드오프

### [Ch.11] 실험 테이블에서 스코어 컬럼별 회귀 필터와 통계 요약으로 프롬프트 변경 품질 저하 감지
ExperimentItemsTable은 각 실험 런의 스코어를 개별 컬럼으로 분리 표시하며, ScoreColumnHeaderSummary로 컬럼별 평균/분포를 헤더에 요약한다. scoreComparisonFilter를 통해 베이스라인 대비 회귀(점수 하락) 행만 필터링할 수 있으며, computeScoreDiffs()와 calculateNumericDiff()로 런 간 수치 차이를 계산한다. 스코어 컬럼은 collectPresentScoreKeys()로 실제 데이터에 존재하는 키만 동적으로 생성되어 빈 컬럼이 표시되지 않는다.

**동작 흐름:**
- 실험 런 데이터 로드 → collectPresentScoreKeys() → 실제 존재하는 스코어 키 수집
- createScoreColumns() → 각 스코어 키별 LangfuseColumnDef 생성 (ScoreColumnHeaderSummary 포함)
- summariseScoreColumn() → 컬럼별 평균/분포 계산 → ScoreColumnHeaderSummary 헤더 렌더링
- useScoreComparisonFilters() → rowPassesScoreComparisonFilters() → 회귀 행 필터링
- computeScoreDiffs() + calculateNumericDiff() → DiffLabel 렌더링 (베이스라인 대비 증감)

**핵심 파라미터/상수:** `EXPERIMENT_IO_TRUNCATE_LENGTH (실험 입출력 표시 최대 길이)`, `formatScoreValue: value.toFixed(2) (스코어 소수점 2자리 표시)`, `COMPARISON_OPERATOR_PROPERTY (회귀 필터 비교 연산자 속성)`

**실제 구현 코드:**
- [ExperimentItemsTable.tsx (L86-L131)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/components/table/ExperimentItemsTable.tsx#L86-L131) — `collectPresentScoreKeys / useScoreComparisonFilters`: 실제 존재하는 스코어 키 수집 및 회귀 필터 훅 임포트 — 동적 스코어 컬럼 생성의 진입점
- [formatScoreValue.ts (L1-L2)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/fns/formatScoreValue.ts#L1-L2) — `formatScoreValue`: 스코어 값을 소수점 2자리로 포맷 — 실험 테이블 전체에서 일관된 스코어 표시

- 📌 **개발자 직접 근거:** 수집된 PR/Issue·주석에 명시적 언급 없음
- 🧠 **AI 코드 추론:** collectPresentScoreKeys()로 실제 데이터 기반 동적 컬럼 생성은 평가자 스키마를 사전 정의하지 않아도 되는 schema-on-read 패턴으로, 새 평가자 추가 시 마이그레이션 없이 즉시 반영됨 / 회귀 필터와 DiffLabel의 조합은 단순 점수 표시를 넘어 '어떤 케이스에서 어떤 평가자가 얼마나 나빠졌는가'를 직접 드릴다운할 수 있는 근본 원인 분석 워크플로우를 지원
