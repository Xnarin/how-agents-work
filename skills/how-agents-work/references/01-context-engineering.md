---
chapter: "01"
title: "Context Engineering — 실전 설계 플레이북"
repos: ["deepagents", "browser-use", "cline", "opencode", "letta-code", "aider", "graphrag"]
---

# Chapter 01. Context Engineering — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** **덜 가져오고(Select), 넣기 전에 자르고(Offload/Clip), 쌓이면 요약하되(Compact) 원본은 불변으로 보존하며(Immutable Source), 장애 복구는 LLM 없이 결정론적으로(Deterministic Fallback).**
> 비용 계단: `소스 절단/오프로드(LLM 0회) → tool args 축약(LLM 0회) → 구조화 요약(LLM 1회) → overflow 시 결정론적 절단(LLM 0회)`

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 출력 크기가 입력과 무관한 덤프형 도구(grep, 로그, `cat`, DOM)가 있다 | **Source-level Offload + Stub**: 임계 초과 시 전문을 파일로 저장하고, head/tail 미리보기와 `read_file(offset, limit)` 안내만 남김 | Deep Agents `_offload_tool_result`, `_create_content_preview` / Browser Use `MAX_OUTPUT_CHARS = 12_000`(워커 측 절단, 전문 파일 경로 부착) | 히스토리 요약만으로 대응. 단일 결과 하나가 요약 전에 창을 터뜨림 |
| **If** 대상 구조가 매번 다르고(웹페이지·이질 데이터) 강한 코드 모델을 쓴다 | **Model-driven Extraction**: 범용 직렬화 도구를 없애고 모델이 `js()`/CDP/Python으로 필요한 필드만 `print` | Browser Use 1.0의 `browser_use.dom` 제거. PR #4587(20k 요소 O(n²) 캡처 타임아웃), PR #5541(규칙 땜질)의 귀결 | 직렬화기에 상한·규칙을 계속 덧붙이는 패치 루프 |
| **If** 코드베이스나 문서 코퍼스에서 "어디를 볼지"부터 골라야 한다 | **Repo Map / Ratio Budget**: 코드는 tree-sitter 심볼 골격 지도(`map_tokens=1024`, 채팅 파일이 0개면 확장), 문서는 섹션별 토큰 비율 분할 | Aider RepoMap / GraphRAG Local `max_context_tokens=12_000`, `community_prop=0.15`, `text_unit_prop=0.5` (DRIFT는 원문 0.9) | top-k 청크 무제한 주입. Aider 경고: *"Too much irrelevant code can confuse LLMs."* |
| **If** 장기 세션에서 히스토리가 창 한계에 근접한다 | **Fraction Trigger + Keep Recent Raw**: 창의 85%에서 요약하고 최근 10~30%는 원문 유지. 요약 응답 공간을 별도로 확보 | Deep Agents `('fraction',0.85)`/`keep 0.10`, `_SUMMARY_REPLY_FLOOR=8192` / Letta `sliding_window` 30%, 요약 300~500단어 상한 / Browser Use 75% 체크포인트 | 앞부분 단순 절단. 첫 턴의 목표·제약이 가장 먼저 사라짐 |
| **If** 압축 지연(30~60초)이 UX를 해치거나 캐시 할인이 비용의 핵심이다 | **Precompute + Hysteresis**: 한도 전 고정 리드에서 백그라운드 요약을 미리 만들고, 이미지·출력 정리는 N개 누적 후 한 번에 | OpenCode `PRECOMPUTE_LEAD=60,000`(실측 p99 약 22k/step에서 역산) / Browser Use `PRUNE_IMAGES_AT=20`→`KEEP_IMAGE_RESULTS=2` | 매 스텝 과거 메시지 수정. 접두부가 바뀌어 캐시가 붕괴함(27.8M 입력 중 1.6M만 캐시) |
| **If** 감사·롤백·재현이 필요하거나 overflow가 실제로 발생했다 | **Immutable Transcript + Sidecar Projection**, overflow 시 **Basic(결정론) 전용**, 진척 검증과 재시도 상한 | Cline PR #10651(`messages.json` append-only) / Letta `assertLocalCompactionProgress`, `LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS=3` / Browser Use `compact_on_retry`(1회) | 압축 결과로 원본 덮어쓰기, overflow 복구에 LLM 요약 사용, `/compact`를 모델에 텍스트로 전달(CLINE-2503: 모델이 가짜 요약을 지어냄) |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Deep Agents:**
  - 상수: `trigger=('fraction',0.85)`, `keep=('fraction',0.10)`, `_INPUT_HEADROOM=0.95`, `_OUTPUT_RESERVE_CAP_DIVISOR=4`, `_SUMMARY_REPLY_FLOOR=8192`
  - 구조: `TruncateArgsSettings`가 전체 요약보다 **낮은 임계값**에서 먼저 동작해 `write_file`/`edit_file`의 args만 축약합니다. 원본은 `/conversation_history/{session_id}.md`에 append합니다.
  - 상수·예산 계산: `_INPUT_HEADROOM=0.95`, `_OUTPUT_RESERVE_CAP_DIVISOR=4`, `_SUMMARY_REPLY_FLOOR=8192` 정의 ([summarization.py L146-L169](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L146-L169)). 요약 실패 경로에서는 원본 오프로드 보존과 결정론적 폴백을 반드시 별도로 보장해야 합니다.
- **Browser Use:**
  - 상수: `MAX_OUTPUT_CHARS=12_000`(워커에서 절단해 IPC를 넘지 않음), `MAX_IMAGES_PER_CELL=4`, `MAX_IMAGE_SIDE=2048`, `PRUNE_IMAGES_AT=20`, `KEEP_IMAGE_RESULTS=2`
  - 교훈: 히스테리시스로 캐시 접두부를 지킵니다. 반대로 절대 지우지 않으면 Anthropic의 요청당 100장 제한에 걸립니다.
  - PR #4587 → #5541 → 1.0에서 DOM 계층을 제거했습니다. [loop.py L88-L93](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93)
- **Cline:**
  - 상수·전략: `LONG_CONVERSATION_TARGET_RATIO=0.5`, `MAX_INPUT_UNDERESTIMATE_FACTOR`(추정 과소평가 보정), `overflowRecovery=true`이면 `runBasicCompaction`만 허용
  - PR #10651: 원본은 canonical, sidecar는 source-prefix 메타데이터를 가진 파생 뷰입니다.
  - 리뷰 교훈: `--compaction off` 상태에서 `/compact`를 실행하면 sidecar만 쓰이고 런타임이 무시합니다(설정×명령 조합 버그). [compaction.ts L37-L167](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167)
- **OpenCode:**
  - 상수: `PRECOMPUTE_LEAD=60,000`, `RESERVE_SHARE=0.15`, `RESERVE_MIN=16,000`, `SUMMARY_OUTPUT_FLOOR=32,000`, `PRECOMPUTED_TAIL_SHARE=0.4`, `SHRINK_STEPS=[0.85,0.7,0.5,0.35]`, `CHARS_PER_TOKEN=4`, `ESTIMATE_ERROR=0.15`, `CACHE_LIFETIME=5분`
  - 교훈(PR #8465): **context window ≠ input limit**입니다. 둘을 혼동하면 자동 압축이 아예 발동하지 않습니다. [compaction.ts L122-L173](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L122-L173)
- **Letta Code:**
  - 진척 검증: 압축 전후 메시지 수나 토큰이 줄지 않으면 에러를 던집니다(*"Irreducible context"*). 무한 압축 루프를 차단합니다.
  - 상한: transcript fallback을 120,000자에서 2,000자까지 10단계로 줄이고, overflow 재시도는 최대 3회입니다.
  - 최후 수단: user 경계 단위로 절단하고 최신 턴은 반드시 보존합니다. 시스템 프롬프트 floor 검사로 조용한 절단(메모리·페르소나 유실)을 막습니다. [compaction.ts L85-L129](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L85-L129)
- **Aider / GraphRAG:**
  - Aider: 채팅 파일이 0개면 `map_mul_no_files`배로 확장하고 상한은 `max_context_window - 4096`입니다. `RecursionError`가 나면 `max_map_tokens=0`으로 맵이 **조용히** 꺼집니다.
  - GraphRAG: PR #2051은 프로바이더별 Tokenizer를 도입해 예산 계산의 정확도를 확보했습니다. PR #1456은 컨텍스트 순서를 결정적으로 정렬해 캐시를 안정화했습니다. [repomap.py L103-L167](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L103-L167)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
# Hybrid Context Manager: Offload → Compact(fraction) → Deterministic overflow fallback
import json, pathlib, uuid
from dataclasses import dataclass, field

CHARS_PER_TOKEN, ESTIMATE_ERROR = 4, 0.15   # OpenCode: 추정은 과소평가되므로 15% 마진
TRIGGER, KEEP = 0.85, 0.10                  # Deep Agents fraction trigger / keep
MAX_OVERFLOW_COMPACTIONS = 3                # Letta: overflow 재시도 상한

def est_tokens(text: str) -> int:           # 가능하면 서빙 모델의 실제 토크나이저로 교체(GraphRAG PR #2051)
    return int(len(text) / CHARS_PER_TOKEN * (1 + ESTIMATE_ERROR))

def build_bounded_preview(content: str, artifact_path: pathlib.Path, max_preview_chars: int = 3000) -> str:
    """한 줄짜리 대용량 JSON/로그에서도 미리보기가 원본보다 커지지 않도록 문자·라인 이중 상한 적용."""
    suffix = f"\n[Full output: {artifact_path}. Read partially via read_file(path, offset, limit)]"
    budget = max(80, max_preview_chars - len(suffix))
    lines = content.splitlines()
    if len(lines) > 80 and len(content) > budget:
        half = max(30, budget // 2 - 30)
        head = "\n".join(lines[:40])[:half]
        tail = "\n".join(lines[-40:])[-half:]
        omitted = f"... [{max(len(lines) - 80, 0)} lines / {len(content)} chars total] ..."
        body = f"{head}\n{omitted}\n{tail}"
    elif len(content) > budget:
        half = max(30, budget // 2 - 25)
        head = content[:half]
        tail = content[-half:]
        omitted = f"... [{max(len(content) - half * 2, 0)} chars omitted] ..."
        body = f"{head}\n{omitted}\n{tail}"
    else:
        body = content
    return f"{body}{suffix}"

@dataclass
class Ctx:
    input_limit: int                        # context window가 아닌 INPUT limit(OpenCode PR #8465)
    floor_text: str                         # system prompt + tool schema + pinned memory
    messages: list = field(default_factory=list)   # 모델에 보낼 projection(view)
    store: pathlib.Path = pathlib.Path("artifacts")
    session_id: str = field(default_factory=lambda: uuid.uuid4().hex[:8])
    _artifact_seq: int = 0                  # 세션별 디렉터리 + 단조 카운터로 재시작·압축 후에도 충돌 방지

    def __post_init__(self):
        self.session_dir = self.store / self.session_id
        self.session_dir.mkdir(parents=True, exist_ok=True)
        # Letta floor check: 고정 영역만으로 넘치면 압축으로 못 고침 → 명시적 실패(조용한 절단 금지)
        if est_tokens(self.floor_text) >= self.input_limit:
            raise ValueError("prompt floor exceeds input limit")

    def _next_artifact_path(self, prefix: str, call_id: str = "") -> pathlib.Path:
        self._artifact_seq += 1
        tag = f"{call_id}_{self._artifact_seq}" if call_id else f"{prefix}_{self._artifact_seq}"
        return self.session_dir / f"{tag}.log"

    def append(self, role: str, content: str, call_id: str = "", offload_at: int = 4000, max_preview_chars: int = 3000):
        # 원본은 세션별 불변 append-only 파일로 보존(Cline canonical transcript)
        with open(self.session_dir / "transcript.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"session_id": self.session_id, "role": role, "content": content}, ensure_ascii=False) + "\n")
        if role == "tool" and est_tokens(content) > offload_at:   # offload_at은 실측으로 튜닝
            p = self._next_artifact_path("tool", call_id)
            p.write_text(content, encoding="utf-8")
            content = build_bounded_preview(content, p, max_preview_chars=max_preview_chars)
        self.messages.append({"role": role, "content": content})

    def total(self) -> int:
        return est_tokens(self.floor_text) + sum(est_tokens(m["content"]) for m in self.messages)

    def _tokens_to_max_chars(self, max_tokens: int) -> int:
        return max(40, int(max_tokens * CHARS_PER_TOKEN / (1 + ESTIMATE_ERROR)) - 4)

    def _shrink_single_message(self, msg: dict, max_tokens: int, force_shrink: bool = False) -> dict:
        """메시지가 예산을 넘거나 강제 overflow 시 결정론적으로 축소해 진척과 한도 준수를 보장."""
        raw = msg["content"]
        target_chars = self._tokens_to_max_chars(max_tokens)
        if force_shrink and len(raw) <= target_chars:
            target_chars = max(40, len(raw) // 2)
        if len(raw) <= target_chars:
            return msg
        p = self._next_artifact_path("oversized")
        p.write_text(raw, encoding="utf-8")
        shrunk = build_bounded_preview(raw, p, max_preview_chars=target_chars)
        # 미리보기 메타문구조차 target_chars를 넘을 정도로 예산이 극도로 좁으면 순수 문자 절단으로 한도 보장
        if len(shrunk) > target_chars:
            shrunk = raw[: max(16, target_chars - 24)] + f"... [see {p.name}]"
            shrunk = shrunk[:target_chars]
        return {**msg, "content": shrunk}

    def prepare_turn(self, summarize, overflow: bool = False, attempt: int = 0):
        if attempt >= MAX_OVERFLOW_COMPACTIONS:
            raise RuntimeError("compaction made no progress")       # 무한 루프 차단
        if not overflow and self.total() < TRIGGER * self.input_limit and self.total() <= self.input_limit:
            return self.messages
        before = self.total()
        available = self.input_limit - est_tokens(self.floor_text)
        if available <= 16:
            raise RuntimeError("irreducible context: floor leaves no room for messages")
        keep_budget = min(int(KEEP * self.input_limit), max(16, available // 2))
        kept = []
        for m in reversed(self.messages):                           # 최근 원문 보존
            if sum(est_tokens(k["content"]) for k in kept) + est_tokens(m["content"]) > keep_budget:
                break
            kept.insert(0, m)
        if not kept and self.messages:
            latest = self.messages[-1]
            latest_budget = max(16, available - (40 if len(self.messages) > 1 else 0))
            if est_tokens(latest["content"]) > latest_budget:
                latest = self._shrink_single_message(latest, latest_budget)
            kept = [latest]
        old = self.messages[: len(self.messages) - len(kept)]
        head = None
        if old:
            head_budget = max(16, available - sum(est_tokens(k["content"]) for k in kept))
            if overflow:  # 복구 경로는 LLM 금지 → 결정론적 drop(Cline basic)
                alert = f"[system_alert] {len(old)} older msgs dropped; see transcript.jsonl"
                head = {"role": "system", "content": alert[: self._tokens_to_max_chars(head_budget)]}
            else:         # 정상 경로: 요약 실패/Timeout 또는 긴 요약 초과 시 결정론적 복구로 폴백
                try:
                    summary = summarize(old)
                except Exception:
                    return self.prepare_turn(summarize, overflow=True, attempt=attempt + 1)
                if est_tokens(summary) > head_budget:
                    return self.prepare_turn(summarize, overflow=True, attempt=attempt + 1)
                head = {"role": "system", "content": summary}
        self.messages = ([head] + kept) if head else kept
        # 강제 overflow 불변식: 단일·다중 메시지 모두 전체 토큰이 반드시 감소하거나 축소 불가 사유를 명시
        if overflow and self.total() >= before and self.messages:
            longest_idx = max(range(len(self.messages)), key=lambda i: len(self.messages[i]["content"]))
            target_tok = min(available, max(16, est_tokens(self.messages[longest_idx]["content"]) // 2))
            shrunk = self._shrink_single_message(self.messages[longest_idx], target_tok, force_shrink=True)
            if len(shrunk["content"]) < len(self.messages[longest_idx]["content"]):
                self.messages[longest_idx] = shrunk
            elif len(self.messages) > 1:
                self.messages = self.messages[-1:]
            else:
                raise RuntimeError("irreducible context: remaining message already at minimum stub size")
        # 진척 검증 + 실제 input_limit 준수 이중 확인
        if self.total() >= before or self.total() > self.input_limit:
            return self.prepare_turn(summarize, overflow=True, attempt=attempt + 1)
        return self.messages
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **소스 계층 하드 상한:** 단일 도구 결과 상한과 오프로드가 히스토리 압축과 *별도로* 있는가? 절단은 워커·도구 측에서 하고, 스텁에 전문 경로와 `offset/limit`을 명시했는가?
- [ ] **재조회율 계측:** 미리보기만 보고 오판하는 실패 모드를 확인하기 위해 "오프로드 후 `read_file` 호출률"을 측정하는가? 필요한 모델에는 continuation notice를 붙이는가(Nemotron 사례)?
- [ ] **트리거 정확도:** 모델별 **input limit**과 실제 토크나이저(또는 10~15% 안전 계수)를 쓰는가? 시스템 프롬프트 floor 초과 시 명시적으로 실패하는가?
- [ ] **결정론적 복구:** overflow 복구가 LLM 호출 없이 성공하는가? 진척 검증, 재시도 상한(1~3회), 429 재시도에도 같은 overflow를 한 번만 소비하는 플래그(`compact_on_retry`)가 있는가?
- [ ] **원본 불변 + 동시성:** 압축이 원본을 덮어쓰지 않는가? 세션 mutex, prefix 검증, compaction on/off × `/compact` 조합 테스트를 갖췄는가?
- [ ] **캐시·관측성:** 정리 빈도와 컨텍스트 순서가 결정적이고 캐시 친화적인가? 비용을 "캐시 미적용 토큰"으로 측정하는가? 압축 이벤트(트리거 원인, 전후 토큰, 전략, 요약 비용)와 repo map 비활성화 같은 조용한 실패를 메트릭으로 노출하는가?
