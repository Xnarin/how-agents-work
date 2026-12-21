---
repo_id: "ragflow"
title: "RAGFlow"
github: "infiniflow/ragflow"
commit_sha: "a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1"
chapters: ["10", "11", "12"]
---

# RAGFlow 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [infiniflow/ragflow](https://github.com/infiniflow/ragflow)
- **분석 기준 커밋:** [`a599bfbc7b17`](https://github.com/infiniflow/ragflow/tree/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1)

## 핵심 아키텍처 요약
RAGFlow의 Go 백엔드는 두 경로로 동작합니다. 첫째는 `ChatPipelineService.AsyncChat`의 고정 파이프라인으로, 질의 정제 → 하이브리드 검색 → rerank → child chunk 보강 → citation 프롬프트 → LLM 순서로 진행합니다. 둘째는 `internal/agentic_rag`의 eino ADK 기반 ReAct 에이전트 경로로, search_chunks, grep_chunks, list_chunks 같은 검색 도구를 반복 호출하며 기본 상한은 120회입니다. 검색 계층인 `nlp.RetrievalService`는 엔진 내부에서 BM25와 dense 결과를 융합한 뒤, 원 질문의 어휘 근거를 이용한 evidence boost로 순위를 다시 매깁니다. 메모리 검색은 semantic, bm25, graph, temporal 네 개 arm을 Go 쪽에서 RRF로 융합합니다. 에이전트 실행 중에는 도구 호출 수와 오류, 소요 시간, 검색된 문서와 노출된 문서의 차이, deep/shallow read chunk를 ledger에 기록하고 최종 결과로 내보냅니다. 이 데이터는 BrowseComp-Plus 같은 벤치마크 채점과 실패 진단에 직접 쓰입니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `ChatPipelineService / AsyncChat` | 검색 → rerank → citation 프롬프트 → LLM 생성까지 담당하는 공용 RAG 채팅 파이프라인입니다. 에이전트 턴의 트레이스·사용량 결과(AsyncChatResult)도 정의합니다. | [chat_pipeline.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/chat_pipeline.go) |
| `agentic_rag.Input / ReAct agent` | eino ADK 기반 ReAct 에이전트의 입력 계약입니다. 재시도 정책과 도구 호출·검색 ledger(ToolCallCounts, RetrievedDocIDs, Serves 등)를 포함합니다. | [agent.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/agent.go) |
| `nlp.RetrievalService` | 하이브리드 검색 요청(kNN, 가중치, rerank 후보 수)을 처리하고 evidenceRank로 어휘 근거 기반 재정렬을 수행합니다. | [retrieval.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go) |
| `MemoryService.searchFactsWithArms` | semantic, bm25, graph, temporal 네 개 arm의 독립 검색 결과를 RRF로 융합하는 메모리 사실 회상 경로입니다. | [memory_retrieval.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go) |
| `agentic_rag helper (snippet shaping, tool_error)` | locate 도구들이 공유하는 snippet 경계 정렬 규칙과, 도구 실패를 모델이 읽을 수 있는 `<tool_error>` 결과로 바꾸는 guardedToolRun을 담당합니다. | [helper.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go) |
| `retrieval_serve_log` | 모델에 실제로 전달된 chunk마다 debug 로그를 한 줄씩 남기고 served ledger를 갱신합니다. | [retrieval_serve_log.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/retrieval_serve_log.go) |
| `NLPRetrievalAdapter` | 에이전트 도구 계층의 RetrievalRequest를 프로덕션 nlp.RetrievalService 요청으로 변환합니다(TopK 미지정 시 TopN*4 등). | [retrieval_nlp.go](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go) |

## 추출된 핵심 메커니즘

### [Ch.10] 원 질문 어휘 근거(evidence)로 하이브리드 검색 순위를 보정하되 유사도 점수는 유지
하이브리드 검색과 rerank 이후, 질문 확장 이전의 원 질문(EvidenceQuery)에서 뽑은 핵심 용어가 chunk 본문이나 제목에 실제로 등장하는지 다시 확인합니다. 근거가 있는 후보에만 정렬용 boost를 더하고, 사용자에게 보고하는 similarity와 threshold는 바꾸지 않습니다. 어휘 근거가 없는 의미 기반 hit도 버리지 않고 원래 점수를 그대로 유지합니다.

**동작 흐름:**
- RetrievalRequest.EvidenceQuery에 확장 전 질문을 설정합니다. 비어 있으면 evidence ranking을 하지 않습니다.
- evidenceTerms → 숫자만으로 된 질문은 식별자로 보고 그대로 사용합니다. 그 외에는 불용어(중국어·영어)를 제거하고 analyzer 토큰을 최대 8개까지 채운 뒤, 원형 단어로 총 10개까지 보충합니다.
- evidenceText → ES/OpenSearch는 content_ltks/title_tks에 저장된 analyzer 토큰과 비교하고, Infinity는 원문으로 fallback합니다.
- evidenceIndex → 띄어쓰기 언어는 단어 경계 일치를 요구하고, 한자·가나·한글은 연속 텍스트 내부 일치도 허용합니다.
- evidenceRank → hit가 있으면 score + evidenceBoost(0.5)에 앞부분 등장 가중치 64/(64+pos)의 평균을 더합니다. 질문 전체가 그대로 일치하면 +3, 가장 구체적인 '#' heading 라벨이 질문에 포함되면 +1을 더합니다.
- diversifyDatasets → DiversifyDatasets가 켜져 있으면 kb_id별 첫 hit를 앞으로 올려 데이터셋 다양성을 확보합니다.

**핵심 파라미터/상수:** `evidenceBoost = 0.5`, `analyzer 토큰 cap 8, 원형 단어 포함 총 cap 10`, `early weight = 64 / (64 + pos)`, `exact match 보너스 +3, heading label 보너스 +1`, `NLPRetrievalAdapter 기본 topN = 8, KNNTopK fallback = TopN*4`

**실제 구현 코드:**
- [retrieval.go (L68-L101)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L68-L101) — `RetrievalRequest`: EvidenceQuery, VectorSimilarityWeight, RerankCandidatesCount, VectorOnly 등 하이브리드 검색 파라미터를 정의합니다.
- [retrieval.go (L122-L165)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L122-L165) — `evidenceTerms`: 불용어 제거와 analyzer 토큰 및 원형 단어 혼합으로 근거 용어를 추출합니다.
- [retrieval.go (L207-L265)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265) — `evidenceBoost / evidenceRank`: 정렬 점수에만 근거 boost, 위치 가중치, exact/heading 보너스를 적용합니다.
- [retrieval_nlp.go (L27-L58)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go#L27-L58) — `NLPRetrievalAdapter translation rules`: 에이전트 요청을 하이브리드 검색 요청으로 변환합니다(TopK fallback TopN*4로 rerank 여유분 확보).

- 📌 **개발자 직접 근거:** retrieval.go 주석: 'evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold.' / retrieval.go 주석: 'Candidates with no lexical support keep their original score instead of being discarded.' 및 'never let the majority gate remove a semantically relevant vector hit.' / retrieval_nlp.go 주석: 'fallback KNNTopK=TopN*4 so rerank has headroom' / PR #23663: 'a visible passage now uses the highest similarity and corresponding vector across its own hit and eligible description hits while retaining its earliest valid evidence position.'
- 🧠 **AI 코드 추론:** rerank 모델 점수와 어휘 근거 점수를 분리해, 근거 검증을 '정렬 tie-breaker'로만 쓰는 보수적 설계로 보입니다. 이를 통해 threshold 의미가 바뀌는 회귀를 피합니다. / 숫자 질문을 식별자로 보존하는 분기는 사번이나 조항 번호 같은 정확 일치 질의가 stemming 과정에서 손상되는 문제를 막으려는 것으로 추정됩니다.

### [Ch.10] semantic/bm25/graph/temporal 4-arm 독립 검색 후 Go측 RRF 융합 (fail-open)
장기 대화 메모리 회상에서 단일 하이브리드 쿼리는 엔티티 네트워크나 시간창으로만 도달할 수 있는 사실을 놓칩니다. 그래서 네 개 arm을 독립적인 SearchRequest로 실행하고 Go에서 RRF로 융합한 다음 reranker에 넘깁니다. temporal arm은 질문이 시간창을 명시할 때만 투표권을 가집니다. 일부 arm이 실패해도 해당 arm의 recall만 잃고 나머지 arm으로 계속 진행합니다.

**동작 흐름:**
- memoryArmSelection(params['arms'])로 실행할 arm을 정하고, ValidateMemoryArms로 알 수 없는 이름을 400 에러로 거부합니다.
- temporal arm은 명시적으로 요청되지 않았고 memoryQuestionWindow도 없으면 비활성화합니다.
- semantic: memoryMessageDenseExpr → searchMemoryArm (Weight 1)
- bm25: memoryMessageTextExpr → Weight 0.5 + keywords_similarity_weight(기본 0.7)
- graph: memoryGraphArm, 시작 엔티티는 최대 5개 (Weight 1)
- 실패한 arm은 noteArmError로 warn 로그만 남기고 계속 진행합니다(attempted/succeeded 카운트).
- RRF 융합 → orderSupersededLast(invalid_at이 있는 행을 뒤로 보냄) → memoryFusionDepth로 rerank pool을 자른 뒤 reranker 호출

**핵심 파라미터/상수:** `memoryArmCandidateCap = 120 (arm당, 총 480 후보)`, `memoryGraphEntityLimit = 5`, `memoryTemporalArmWeight = 0.8`, `keywords_similarity_weight 기본 0.7, similarity_threshold 기본 0.2`

**실제 구현 코드:**
- [memory_retrieval.go (L17-L55)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55) — `four-arm fact recall / constants`: 4-arm RRF 설계 의도와 arm cap, graph seed 수, temporal weight 상수를 정의합니다.
- [memory_retrieval.go (L175-L194)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L175-L194) — `orderSupersededLast`: invalid_at으로 닫힌 행을 안정 분할로 뒤로 보냅니다.
- [memory_retrieval.go (L242-L317)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L242-L317) — `searchFactsWithArms`: temporal 게이팅, arm별 검색, fail-open 오류 처리를 수행합니다.

- 📌 **개발자 직접 근거:** memory_retrieval.go 헤더 주석: 'One hybrid query ... misses what a long conversation needs: a subject reached through the entity network, and a period reached through the time window.' / memoryArmCandidateCap 주석: 'at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)' / temporal arm 주석: 'Measured on BEAM, 42.9% of the rows it contributed carried the newest date' → 시간창이 있을 때만 투표권 부여 / 주석: 'one unavailable arm costs its own recall only, while every arm failing means the query could not run.'
- 🧠 **AI 코드 추론:** 엔진 내부 fusion 대신 Go측 RRF를 택한 것은 ES/Infinity 등 여러 엔진에서 동일한 동작을 보장하고, arm별 기여도를 관측하려는 목적으로 보입니다. / 명시적 arms 요청과 기본 활성화를 구분하는 설계는 프로덕션 게이팅과 ablation 실험을 하나의 코드 경로로 유지하기 위한 것으로 보입니다.

### [Ch.10] 정답 문장이 잘리지 않도록 문단·문장 경계로 확장하는 snippet shaping
grep_chunks, search_bm25_chunks, search_chunks가 하나의 규칙 세트로 snippet을 만듭니다. 고정 바이트 창은 키워드 바로 뒤의 정답 문장을 자르는 경우가 많았습니다. 그래서 짧은 chunk는 통째로 보내고, 긴 chunk는 문단 → 문장 경계 순으로 확장합니다. 잘린 경우에는 truncated로 표시해 모델이 deep-read하도록 유도합니다.

**동작 흐름:**
- snippetForMatches(content, start, end) 호출
- chunk가 snippetWholeChunkRunes(600) 이하이면 통째로 반환합니다.
- hit 간 거리가 snippetMaxRunes(1200)를 넘으면, chunk가 3000 rune 이하일 때 통째로 보내고, 그보다 크면 첫 클러스터만 보내고 truncated로 표시합니다.
- paragraphBounds로 빈 줄 단위 문단을 구해 1200 이내면 문단 전체를 반환합니다.
- 그 외에는 양쪽에 최소 240 rune을 두고 snapToWordStart와 alignToSentenceStart로 문장 경계에 맞춥니다(허용 오차 240).
- literal 매치가 없는 BM25 hit는 previewForChunk로 chunk 앞부분을 preview로 표시합니다.

**핵심 파라미터/상수:** `snippetWholeChunkRunes = 600`, `snippetSpanWholeChunkRunes = 3000`, `snippetMaxRunes = 1200`, `snippetMinContextRunes = 240`, `snippetAlignTolerance = 240`, `snippetWholeCollapseRatio = 0.9`

**실제 구현 코드:**
- [helper.go (L198-L225)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L198-L225) — `snippet shaping constants`: 모든 locate 도구가 공유하는 snippet 크기와 정렬 상수, 그리고 각 상수의 근거 주석입니다.
- [helper.go (L237-L252)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L237-L252) — `previewForChunk`: literal 매치가 없는 lexical hit에 chunk 앞부분 preview를 제공합니다.
- [helper.go (L254-L320)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L254-L320) — `snippetForMatches`: whole → span-whole → paragraph → sentence 순으로 확장하는 규칙입니다.

- 📌 **개발자 직접 근거:** helper.go 주석: 'a fixed byte window ends mid-sentence and hides the sentence right after the keyword — observed as the document surfaced as a snippet, but the paragraph carrying the answer was never read' / helper.go 주석(snippetAlignTolerance): 'A hard cap that cuts mid-sentence is worse than a few dozen extra runes: the cut sentence is exactly where the answer tends to sit.' / previewForChunk 주석: 'Shipping an empty snippet left the model holding a chunk_id and no text, which is how a document ends up surfaced but never read'
- 🧠 **AI 코드 추론:** 검색 품질 문제를 '어떤 chunk를 찾았나'에 더해 '찾은 chunk의 어느 부분을 보여줬나'로 확장해 다룬 점이 특징입니다. 근거 문장이 모델에 도달하지 않아 생기는 환각을 줄이는 근거 노출 설계로 보입니다. / snippet 크기를 rune 단위로 계산하는 것은 다국어(CJK) 텍스트에서 바이트 단위 절단 오류를 피하기 위한 것으로 보입니다.

### [Ch.11] 도구 호출 궤적 ledger로 Retrieved와 Served, Deep와 Shallow read를 분리해 벤치마크 채점
에이전트 턴마다 동시성 안전한 ledger에 다음 항목을 누적합니다: 도구별 호출 수·오류 수·오류 샘플·누적 시간, 실제로 연 문서(RetrievedDocIDs)와 노출만 된 문서(ServedDocIDs), deep/shallow read chunk id. 최종 결과(AsyncChatResult)로 내보내 벤치마크가 retrieval recall과 궤적을 함께 평가합니다. LLM 호출별 토큰 사용량(LLMTurns)도 함께 보고합니다.

**동작 흐름:**
- Input에 ToolCallCounts, ToolCallErrors, ToolErrorSamples, ToolCallDurations(durationAccumulator), RetrievedDocIDs(docIDLedger), ChunkReads(chunkReadLedger), Serves(servedLedger)를 주입합니다.
- 같은 라운드의 tool_call은 병렬로 실행되므로 durationAccumulator.Add는 mutex로 보호합니다.
- docIDLedger는 full-content 도구(search_chunks, list_chunks)의 doc_name을 파일 stem으로 정규화해 기록합니다.
- consumeAgentEvents가 `<tool_error` 마커와 severity='error'를 감지해 오류를 집계합니다.
- 턴 종료 후(delivery gate 포함) AsyncChatResult에 retrieved_docids, served_docids, deep_read_chunk_ids, usage.llm_turns 등을 채웁니다.

**핵심 파라미터/상수:** `defaultMaxIterations = 120 (기존 50에서 상향)`, `RAGFLOW_AGENTIC_MAX_ITERATIONS (common.EnvAgenticMaxIterations)`, `TurnUsage.LLMTurns: ReAct iteration, repair, audit, synthesis 호출별 토큰`

**실제 구현 코드:**
- [agent.go (L106-L145)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/agent.go#L106-L145) — `Input (ledger fields)`: 도구 호출·오류·시간·문서·chunk read ledger 주입점입니다.
- [agent.go (L147-L166)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/agent.go#L147-L166) — `defaultMaxIterations / agenticMaxIterations`: 멀티홉 벤치마크를 위해 루프 상한을 120으로 상향하고 env로 덮어쓸 수 있게 합니다.
- [agent.go (L281-L320)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/agent.go#L281-L320) — `durationAccumulator / docIDLedger`: 병렬 도구 호출에 안전한 누적기와 벤치마크용 문서 ledger입니다.
- [chat_pipeline.go (L139-L206)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/chat_pipeline.go#L139-L206) — `AsyncChatResult (benchmark fields)`: RetrievedDocIDs와 ServedDocIDs의 의미 차이, deep/shallow read, Usage, Elapsed를 정의합니다.
- [chat_pipeline.go (L251-L269)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/chat_pipeline.go#L251-L269) — `TurnUsage`: 턴 전체 LLM 호출의 토큰 집계와 호출별 LLMTurns 분해입니다.

- 📌 **개발자 직접 근거:** agent.go 주석: 'Citation payloads only carry what the final answer quotes, but benchmarks score retrieval recall against everything the agent ever pulled, so the tally has to be taken per tool call.' / chat_pipeline.go 주석: 'a document can surface a dozen times and never be opened, and that gap is exactly where a retained candidate sits on a document nobody read.' / agent.go 주석: defaultMaxIterations는 'multi-step benchmark questions ... routinely need more than 50 model turns' 때문에 상향되었습니다. / chat_pipeline.go 주석: 'Reported as raw facts: whether an uncited read chunk matters is the auditor's judgement, not the ledger's.'
- 🧠 **AI 코드 추론:** 평가 지표를 프로덕션 응답 스키마(omitempty JSON)에 직접 포함시켜, 별도 평가 하네스 없이 같은 API로 회귀를 측정하려는 설계로 보입니다. / 'located'와 'retrieved'를 분리한 것은 recall 지표가 snippet 노출량에 부풀려지는 것을 막고, 실패 원인별로 다른 수정 방향을 정하기 위한 것으로 보입니다.

### [Ch.12] served chunk 단위 debug 로그와 모델이 읽는 `<tool_error>`, 일시 오류만 재시도하는 정책
일반 tool-result 로그는 2000자에서 잘리기 때문에, 모델에 실제로 전달된 chunk마다 별도 debug 레코드(chunk_id, 크기, truncated/preview, query_terms 매치 수, 본문)를 남깁니다. 이를 session_id로 연관시켜 recall miss와 reasoning miss를 구분합니다. 도구에서 Go error가 나면 ReAct 루프 전체가 중단되므로, guardedToolRun이 이를 `<tool_error>` XML 결과로 변환해 루프를 이어 가고 운영자 로그에도 warn을 남깁니다. LLM 호출은 529/429/5xx/전송 오류만 2s→5s→10s backoff로 재시도하고, 이미 스트림이 나간 경우나 Generate 예산이 소진된 경우는 재시도하지 않습니다. 단계별 진행은 ThinkEvent로 구조화해 클라이언트에 전송합니다.

**동작 흐름:**
- 도구 결과 반환 시 logServedChunks를 호출해 servedLedger.Add(query, DocNameStem)를 갱신하고, chunk마다 DebugCtx로 servedChunkFields를 기록합니다.
- deep-read passage는 sufficiency filter 이후 logServedDeepRead가 ref_attr([ID:n])와 함께 기록합니다. 이를 통해 citation과 원문을 역매핑할 수 있습니다.
- 도구 실패 시 guardedToolRun → WarnCtx 로그 → toolErrorNotice(400 rune으로 절단) → `<tool_error tool severity>` 결과를 모델에 전달합니다.
- LLM 오류는 agentModelRetryConfig.ShouldRetry에서 판정합니다: OutputMessage가 있거나 Canceled이거나 Generate deadline이면 재시도하지 않고, transientLLMError면 재시도합니다.
- 단계별 tool/status/cause/results/sources/duration_ms를 ThinkEvent로 SSE think_event에 전송합니다.

**핵심 파라미터/상수:** `serveLogSnippetRunes = 1200`, `serveLogContentRunes = 6000`, `toolErrorNotice 메시지 cap 400 runes`, `llmRetryMax = 1 (3에서 하향)`, `backoff 2s → 5s → 10s`, `transient markers: '529', '429', 'rate limit', 'status 5', '速率限制', '用量上限', 'dial tcp', 'connection reset' 등`

**실제 구현 코드:**
- [retrieval_serve_log.go (L31-L100)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/retrieval_serve_log.go#L31-L100) — `servedChunkFields / logServedChunks`: served chunk 단위 debug 레코드와 served ledger 갱신을 담당합니다.
- [retrieval_serve_log.go (L102-L138)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/retrieval_serve_log.go#L102-L138) — `servedDeepReadFields / logServedDeepRead`: deep-read 본문과 ref_attr를 기록해 citation과 원문을 역추적할 수 있게 합니다.
- [retrieval_serve_log_test.go (L47-L95)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/retrieval_serve_log_test.go#L47-L95) — `TestServedChunkLogFields`: serve 레코드의 필드 형태, query_terms 수, snippet cap을 테스트로 고정합니다.
- [helper.go (L33-L95)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L33-L95) — `toolErrorXML / guardedToolRun`: 도구 실패를 모델이 읽을 수 있는 `<tool_error>`로 변환하고 warn 로그를 남깁니다.
- [agent.go (L175-L279)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/agent.go#L175-L279) — `agentModelRetryConfig / transientLLMError`: 일시 오류만 재시도하는 판정, 스트림·예산 가드, backoff를 담당합니다.
- [chat_pipeline.go (L211-L249)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/chat_pipeline.go#L211-L249) — `ThinkEvent`: 구조화된 reasoning step 와이어 계약입니다(TestThinkEventWireKeys로 고정).

- 📌 **개발자 직접 근거:** retrieval_serve_log.go 주석: 'Measured on the browsecomp retry batch, 72% of tool-result lines were truncated, which makes the gold string never appears in the log unable to separate a recall miss from a reasoning miss — and the two need opposite fixes.' / helper.go 주석: 'A Go error returned from a tool does not reach the model as a result — it aborts the whole ReAct loop' / agent.go 주석: llmRetryMax를 3에서 1로 낮춘 이유는 'a slow endpoint that fails at the send phase fails the same way on every attempt, so the extra attempts only bought latency' / agent.go 주석: 'Retries are refused once partial content has streamed out ... a retried mid-stream failure would duplicate already-emitted text.' / agent.go SynthModel 주석: failover 인스턴스가 마지막 실패 오류를 30s 캐시하므로 synthesis용 인스턴스를 별도로 둡니다.
- 🧠 **AI 코드 추론:** 트레이스 트리를 표준 tracer 대신 'ledger + 구조화 이벤트 + debug 로그' 세 갈래로 나눈 구조입니다. 실시간 UI(ThinkEvent), 오프라인 채점(ledger), 사후 디버깅(serve log)이라는 서로 다른 소비자에 각각 최적화한 것으로 보입니다(파이프라인 다이어그램에 Langfuse trace 단계도 언급됨). / 오류를 모델 입력으로 되돌려주는 방식은 자가 회복을 가능하게 합니다. 반면 반복 실패가 루프 예산을 소모할 수 있어, ToolCallErrors 집계로 이를 관측하도록 보완한 것으로 추정됩니다.
