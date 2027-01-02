<script setup>
import { ref, computed, onMounted } from 'vue';
import { withBase } from 'vitepress';

const scenarios = [
  {
    id: 'S1',
    code: 'S1',
    tag: 'Streaming',
    title: '텍스트 스트리밍 중 TCP 절단',
    summary: '응답이 65% 지점에서 끊기며 message_stop·stop_reason 없이 스트림이 종료됨',
    faultAt: 65,
    controlLabel: '완료 신호 검증 (message_stop + stop_reason)',
    naive: {
      badge: '잘린 답변을 최종 저장',
      metric: 'savedFinalAnswer = "환불 규정은 다음과 같..." (오염)',
      steps: [
        { text: 'SSE 텍스트 청크 1~4 수신', state: 'ok' },
        { text: '65% 지점에서 TCP 강제 절단 (EOF)', state: 'fault' },
        { text: 'for await 루프 정상 종료로 오판', state: 'bad' },
        { text: '미완성 텍스트를 최종 답변으로 DB 저장', state: 'bad' },
      ],
    },
    hardened: {
      badge: '안전 차단 (저장 거부)',
      metric: 'STREAM_READ_ERROR · savedFinalAnswer = null',
      steps: [
        { text: 'SSE 텍스트 청크 1~4 버퍼링', state: 'ok' },
        { text: '65% 지점에서 TCP 강제 절단 (EOF)', state: 'fault' },
        { text: '명시적 stop_reason / message_stop 부재 감지', state: 'guard' },
        { text: '미완성 응답 폐기 · 부분 usage만 비용 원장 기록', state: 'good' },
      ],
    },
    playbook: '/playbooks/18-streaming-and-production-gateway',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S2',
    code: 'S2',
    tag: 'Tool JSON',
    title: '도구 호출 JSON 인자 절단',
    summary: '{"amount": 5000} 전송 중 {"amount": 50에서 끊겨 잘못된 금액으로 결제 시도',
    faultAt: 48,
    controlLabel: '완전 파싱 + stop_reason="tool_use" 선검증',
    naive: {
      badge: '부분 인자로 잘못 결제',
      metric: 'charge_card(amount=50) 실행 (부수효과 1건 오류)',
      steps: [
        { text: 'tool_use JSON 델타 수신: {"amount": 50', state: 'ok' },
        { text: '48% 지점에서 연결 끊김 (JSON 미완성)', state: 'fault' },
        { text: '느슨한/복구 파서가 50으로 임의 보정', state: 'bad' },
        { text: 'charge_card(50) 실행 — 의도와 다른 금액 청구', state: 'bad' },
      ],
    },
    hardened: {
      badge: '실행 전 차단 (0건)',
      metric: 'INCOMPLETE_TOOL_JSON · 부수효과 0건',
      steps: [
        { text: 'tool_use JSON 델타 버퍼링', state: 'ok' },
        { text: '48% 지점에서 연결 끊김 (JSON 미완성)', state: 'fault' },
        { text: 'strict JSON.parse + 스키마 + stop_reason 검증 실패', state: 'guard' },
        { text: '도구 실행 즉시 거부 · 외부 부수효과 0건 보장', state: 'good' },
      ],
    },
    playbook: '/playbooks/04-tool-calling',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S3a',
    code: 'S3a',
    tag: 'Idempotency',
    title: '도구 실행 직후 커밋 전 크래시 (동일 ID)',
    summary: '결제 API는 성공했으나 결과를 원장에 기록하기 직전 프로세스 강제 종료',
    faultAt: 78,
    controlLabel: 'SQLite WAL PENDING + executionKey 고유 제약',
    naive: {
      badge: '이중 결제 발생 (2회)',
      metric: '외부 결제 2회 실행 · 고객 중복 청구',
      steps: [
        { text: 'charge_card(order-42, 5000) 실행 성공', state: 'ok' },
        { text: '결과 저장 직전 프로세스 SIGKILL 크래시', state: 'fault' },
        { text: '재시작 후 실행 이력 없음 → 동일 도구 재호출', state: 'bad' },
        { text: '외부 결제 API 2번째 실행 완료 (중복 부수효과)', state: 'bad' },
      ],
    },
    hardened: {
      badge: '중복 차단 (1회 보장)',
      metric: '외부 결제 1회 · idempotencyKey 재조회로 결과 복구',
      steps: [
        { text: '실행 전 SQLite BEGIN IMMEDIATE로 PENDING 선기록', state: 'guard' },
        { text: 'charge_card 실행 후 커밋 직전 SIGKILL 크래시', state: 'fault' },
        { text: '재시작 시 PENDING 레코드 감지 → 동일 멱등 키로 상태 조회', state: 'guard' },
        { text: '기존 결제 결과 회수 후 DONE 전이 (실제 결제 1회)', state: 'good' },
      ],
    },
    playbook: '/playbooks/15-reliability',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S3b',
    code: 'S3b',
    tag: 'Semantic Key',
    title: '재시도 시 모델이 새 tool_call_id 발급',
    summary: '재시도 턴에서 LLM이 call_1 대신 call_2로 같은 주문을 다시 호출함',
    faultAt: 72,
    controlLabel: '이중 키 (executionKey + semanticKey) 원장',
    naive: {
      badge: '단일 ID 원장 돌파 (2회)',
      metric: 'call_1 ≠ call_2 → 동일 주문 2회 결제',
      steps: [
        { text: 'Attempt 1: call_1 → charge_card(order-42, 5000) 성공', state: 'ok' },
        { text: '재시도 시 모델이 새 ID(call_2)로 동일 주문 요청', state: 'fault' },
        { text: 'tool_call_id만 검사하는 원장이 신규 요청으로 오판', state: 'bad' },
        { text: '동일 주문에 대해 2번째 결제 실행', state: 'bad' },
      ],
    },
    hardened: {
      badge: '비즈니스 키로 차단 (1회)',
      metric: 'semanticKey(order-42) 일치 → 기존 결과 반환',
      steps: [
        { text: 'Attempt 1: executionKey(call_1) + semanticKey(order-42) 기록', state: 'guard' },
        { text: 'Attempt 2: 새 ID(call_2) + 동일 주문(order-42) 요청', state: 'fault' },
        { text: 'SQLite partial UNIQUE(semanticKey) 충돌 감지 + 인자 대조', state: 'guard' },
        { text: '외부 호출 없이 기존 DONE 결과 안전 재전달 (1회)', state: 'good' },
      ],
    },
    playbook: '/playbooks/15-reliability',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S3c',
    code: 'S3c',
    tag: 'Two Generals',
    title: '비멱등 외부 작업의 실행 결과 불명',
    summary: '멱등 키를 지원하지 않는 이메일 발송 API 호출 직후 크래시(성공 여부 미확인)',
    faultAt: 80,
    controlLabel: 'UNSAFE_WRITE 자동 재시도 금지 (Fail-Closed)',
    naive: {
      badge: '이메일 2통 중복 발송',
      metric: 'send_email() 자동 재시도 → 고객에게 중복 메일',
      steps: [
        { text: 'send_email() 호출 (외부 멱등 키 미지원)', state: 'ok' },
        { text: '응답 수신 직전 네트워크 단절 / 프로세스 크래시', state: 'fault' },
        { text: '타임아웃 만료 후 워커가 자동으로 재실행', state: 'bad' },
        { text: '이미 발송된 메일이 한 번 더 발송됨 (2통)', state: 'bad' },
      ],
    },
    hardened: {
      badge: '안전 중단 (UNKNOWN_OUTCOME_HALT)',
      metric: '자동 재실행 0회 · 수동/외부 조회 확인 전환 (1통)',
      steps: [
        { text: 'UNSAFE_WRITE 도구 실행 전 PENDING + 리스 기록', state: 'guard' },
        { text: '응답 수신 직전 크래시 → 성공 여부 불명 상태', state: 'fault' },
        { text: '리스 만료 시 자동 재시도 금지 → UNKNOWN_OUTCOME_HALT 전이', state: 'guard' },
        { text: '외부 발송 로그 확인 또는 운영자 승인 대기 (중복 0건)', state: 'good' },
      ],
    },
    playbook: '/playbooks/15-reliability',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S4',
    code: 'S4',
    tag: 'Replay',
    title: '도구는 성공·저장됐으나 모델이 결과를 못 받음',
    summary: '티켓 생성은 DB에 저장됐지만 LLM으로 tool_result를 보내기 전 연결 끊김',
    faultAt: 85,
    controlLabel: '원장 저장 결과 Replay (재실행 없이 재전달)',
    naive: {
      badge: '티켓 2개 중복 생성',
      metric: 'create_ticket() 재실행 → 중복 티켓 2건',
      steps: [
        { text: 'create_ticket() 실행 성공 및 로컬 저장', state: 'ok' },
        { text: 'LLM 응답 재개 전 연결 끊김 (모델은 결과 미수신)', state: 'fault' },
        { text: '재시도 시 이전 도구 결과를 재주입하지 않고 도구 재호출', state: 'bad' },
        { text: '동일 내용의 고객 티켓 2개 생성', state: 'bad' },
      ],
    },
    hardened: {
      badge: '저장 결과 Replay (1건)',
      metric: 'REPLAYED_STORED_RESULT · 외부 호출 0회 추가',
      steps: [
        { text: 'create_ticket() 실행 후 결과 페이로드를 원장에 DONE 저장', state: 'guard' },
        { text: '모델 전달 직전 연결 끊김', state: 'fault' },
        { text: '재시도 시 원장에서 DONE 레코드 및 정규화 인자 일치 확인', state: 'guard' },
        { text: '외부 도구 미호출 · 저장된 결과를 모델에 그대로 Replay', state: 'good' },
      ],
    },
    playbook: '/playbooks/07-state-management',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S5',
    code: 'S5',
    tag: 'Divergent Retry',
    title: '재시도에서 모델이 다른 도구/인자를 선택',
    summary: '1차 시도에서 좌석 A1을 예약했는데, 재시도에서 모델이 좌석 B2 예약을 요청',
    faultAt: 60,
    controlLabel: '명시적 분기 정책 (replay-first / compensate / halt)',
    naive: {
      badge: '고아 부수효과 ([A1, B2])',
      metric: 'A1과 B2가 둘 다 활성 상태로 남음',
      steps: [
        { text: 'Attempt 1: reserve_seat(A1) 성공', state: 'ok' },
        { text: '재시도에서 모델이 reserve_seat(B2)로 계획 변경', state: 'fault' },
        { text: '이전 시도 부수효과를 정리하지 않고 B2 그대로 실행', state: 'bad' },
        { text: 'A1(고아) + B2 중복 예약 상태 방치', state: 'bad' },
      ],
    },
    hardened: {
      badge: '정책 기반 보상/차단',
      metric: 'compensate: A1 취소 후 B2만 활성 (고아 0건)',
      steps: [
        { text: 'Attempt 1: reserve_seat(A1) + 보상 함수 메타 기록', state: 'guard' },
        { text: 'Attempt 2: 다른 인자(B2) 요청 감지 (IDEMPOTENCY_CONFLICT / 분기)', state: 'fault' },
        { text: '사전 설정 정책 실행: A1 보상 가능성 검사 → cancel_seat(A1)', state: 'guard' },
        { text: 'A1 정리 확인 후 B2 실행 (또는 halt 정책 시 즉시 중단)', state: 'good' },
      ],
    },
    playbook: '/playbooks/05-error-recovery',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
  {
    id: 'S6',
    code: 'S6',
    tag: 'SSE Dedupe',
    title: '재연결 후 중복·지연 SSE 청크 도착',
    summary: '네트워크 재연결 과정에서 같은 event_id의 델타 청크 3개가 중복 전달됨',
    faultAt: 55,
    controlLabel: 'event_id 기반 중복 제거(Dedupe) 세트',
    naive: {
      badge: '텍스트 오염 & JSON 붕괴',
      metric: '"hello" → "helhello" · 도구 JSON 파싱 실패',
      steps: [
        { text: 'SSE id:101, id:102, id:103 정상 수신', state: 'ok' },
        { text: '재연결 후 게이트웨이가 id:102, id:103을 중복 재전송', state: 'fault' },
        { text: 'ID 확인 없이 모든 델타를 문자열에 그대로 이어붙임', state: 'bad' },
        { text: '출력 문장 중복 오염 및 도구 JSON 구문 오류 발생', state: 'bad' },
      ],
    },
    hardened: {
      badge: '중복 청크 3건 Drop',
      metric: '원문 텍스트·JSON 100% 보존',
      steps: [
        { text: 'SSE id:101, id:102, id:103 수신 및 seenIds 세트 등록', state: 'guard' },
        { text: '재연결 후 중복 id:102, id:103 도착', state: 'fault' },
        { text: 'seenIds.has(event.id) 적중 → 중복 델타 즉시 무시(drop)', state: 'guard' },
        { text: '원본 텍스트와 도구 JSON 무결성 보존', state: 'good' },
      ],
    },
    playbook: '/playbooks/18-streaming-and-production-gateway',
    caseStudy: '/case-studies/01-stream-tool-reliability',
  },
];

const selectedId = ref('S3a');
const guardEnabled = ref(true);
const ran = ref(true);

const current = computed(() => scenarios.find((s) => s.id === selectedId.value) || scenarios[0]);

function selectScenario(id) {
  selectedId.value = id;
  ran.value = true;
  if (typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    url.searchParams.set('scenario', id);
    window.history.replaceState(null, '', url.toString());
  }
}

onMounted(() => {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  const target = params.get('scenario') || window.location.hash.replace(/^#/, '');
  if (target && scenarios.some((s) => s.id === target)) {
    selectedId.value = target;
  }
});
</script>

<template>
  <div class="haw-lab">
    <div class="haw-lab-banner">
      <div>
        <span class="haw-pill">Interactive Simulator · $0 API Cost</span>
        <p class="haw-lab-note">
          브라우저 상태 전이 시뮬레이터입니다. 실제 5-OS-프로세스(<code>fork()</code>) 경합 및 HTTP SSE 장애 주입 결과는
          로컬에서 <code>npm run lab:reliability</code> / <code>npm run lab:multiprocess</code>로 직접 재현할 수 있습니다.
        </p>
      </div>
    </div>

    <div class="haw-scenario-grid" role="tablist" aria-label="장애 시나리오 선택">
      <button
        v-for="s in scenarios"
        :key="s.id"
        type="button"
        role="tab"
        :aria-selected="selectedId === s.id"
        :class="['haw-scenario-btn', { active: selectedId === s.id }]"
        @click="selectScenario(s.id)"
      >
        <span class="haw-sc-top">
          <span class="haw-sc-code">{{ s.code }}</span>
          <span class="haw-sc-tag">{{ s.tag }}</span>
        </span>
        <span class="haw-sc-title">{{ s.title }}</span>
      </button>
    </div>

    <div class="haw-stage">
      <div class="haw-stage-head">
        <div>
          <h3 class="haw-stage-title">{{ current.code }}. {{ current.title }}</h3>
          <p class="haw-stage-summary">{{ current.summary }}</p>
        </div>
        <label class="haw-toggle">
          <input type="checkbox" v-model="guardEnabled" />
          <span class="haw-toggle-track"></span>
          <span class="haw-toggle-label">
            방어 기제: <strong>{{ guardEnabled ? 'ON' : 'OFF (비교 강조)' }}</strong>
          </span>
        </label>
      </div>

      <div class="haw-timeline-bar" aria-label="장애 주입 시점">
        <span class="haw-tl-label">스트림/실행 진행률</span>
        <div class="haw-tl-track">
          <div class="haw-tl-fill" :style="{ width: current.faultAt + '%' }"></div>
          <div class="haw-tl-marker" :style="{ left: current.faultAt + '%' }">
            <span>장애 주입 ({{ current.faultAt }}%)</span>
          </div>
        </div>
      </div>

      <div class="haw-control-pill">
        <span>핵심 방어 패턴:</span>
        <code>{{ current.controlLabel }}</code>
      </div>

      <div class="haw-compare-grid">
        <div class="haw-col haw-col-naive">
          <div class="haw-col-head">
            <span class="haw-col-name">Naive 기본 구현</span>
            <span class="haw-badge haw-badge-bad">{{ current.naive.badge }}</span>
          </div>
          <ol class="haw-steps">
            <li
              v-for="(step, idx) in current.naive.steps"
              :key="idx"
              :class="['haw-step', 'state-' + step.state]"
            >
              <span class="haw-step-num">{{ idx + 1 }}</span>
              <span>{{ step.text }}</span>
            </li>
          </ol>
          <div class="haw-outcome outcome-bad">
            <strong>결과:</strong> {{ current.naive.metric }}
          </div>
        </div>

        <div :class="['haw-col', guardEnabled ? 'haw-col-hardened' : 'haw-col-muted']">
          <div class="haw-col-head">
            <span class="haw-col-name">Hardened 방어 구현</span>
            <span :class="['haw-badge', guardEnabled ? 'haw-badge-good' : 'haw-badge-bad']">
              {{ guardEnabled ? current.hardened.badge : '방어 OFF → Naive와 동일하게 실패' }}
            </span>
          </div>
          <ol class="haw-steps">
            <li
              v-for="(step, idx) in (guardEnabled ? current.hardened.steps : current.naive.steps)"
              :key="idx"
              :class="['haw-step', 'state-' + step.state]"
            >
              <span class="haw-step-num">{{ idx + 1 }}</span>
              <span>{{ step.text }}</span>
            </li>
          </ol>
          <div :class="['haw-outcome', guardEnabled ? 'outcome-good' : 'outcome-bad']">
            <strong>결과:</strong> {{ guardEnabled ? current.hardened.metric : current.naive.metric }}
          </div>
        </div>
      </div>

      <div class="haw-stage-foot">
        <a :href="withBase(current.playbook)" class="haw-link-btn">관련 플레이북 보기 →</a>
        <a :href="withBase(current.caseStudy)" class="haw-link-btn secondary">Case Study #1 실측 데이터 →</a>
        <a :href="withBase('/troubleshoot')" class="haw-link-btn secondary">회귀 테스트 복사하기 →</a>
      </div>
    </div>
  </div>
</template>

<style scoped>
.haw-lab {
  margin: 1.5rem 0 2.5rem;
  font-family: var(--vp-font-family-base);
}

.haw-lab-banner {
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  padding: 0.9rem 1.1rem;
  margin-bottom: 1.1rem;
}

.haw-pill {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  padding: 0.15rem 0.55rem;
  border-radius: 999px;
  margin-bottom: 0.4rem;
}

.haw-lab-note {
  margin: 0;
  font-size: 0.88rem;
  color: var(--vp-c-text-2);
  line-height: 1.6;
}

.haw-scenario-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(205px, 1fr));
  gap: 0.6rem;
  margin-bottom: 1.25rem;
}

.haw-scenario-btn {
  text-align: left;
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-border);
  border-radius: 8px;
  padding: 0.65rem 0.8rem;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.haw-scenario-btn:hover {
  border-color: var(--vp-c-brand-1);
}

.haw-scenario-btn.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.haw-sc-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.4rem;
}

.haw-sc-code {
  font-family: var(--vp-font-family-mono);
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--vp-c-brand-1);
}

.haw-sc-tag {
  font-size: 0.72rem;
  color: var(--vp-c-text-3);
}

.haw-sc-title {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--vp-c-text-1);
  line-height: 1.35;
}

.haw-stage {
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  padding: 1.25rem;
}

.haw-stage-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.9rem;
  margin-bottom: 1.1rem;
}

.haw-stage-title {
  margin: 0 0 0.25rem;
  font-size: 1.15rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.haw-stage-summary {
  margin: 0;
  font-size: 0.9rem;
  color: var(--vp-c-text-2);
}

.haw-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
  user-select: none;
  font-size: 0.86rem;
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  border-radius: 999px;
  padding: 0.35rem 0.75rem;
}

.haw-toggle input {
  accent-color: var(--vp-c-brand-1);
  width: 15px;
  height: 15px;
  cursor: pointer;
}

.haw-timeline-bar {
  margin: 0.9rem 0 1.15rem;
}

.haw-tl-label {
  display: block;
  font-size: 0.78rem;
  color: var(--vp-c-text-3);
  margin-bottom: 0.4rem;
}

.haw-tl-track {
  position: relative;
  height: 10px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  border-radius: 999px;
}

.haw-tl-fill {
  height: 100%;
  background: var(--vp-c-brand-1);
  border-radius: 999px;
  transition: width 0.25s ease;
}

.haw-tl-marker {
  position: absolute;
  top: -4px;
  transform: translateX(-50%);
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #dc2626;
  border: 2px solid var(--vp-c-bg-elv);
  transition: left 0.25s ease;
}

.haw-tl-marker span {
  position: absolute;
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  white-space: nowrap;
  font-size: 0.74rem;
  font-weight: 600;
  color: #dc2626;
}

.haw-control-pill {
  margin: 1.7rem 0 1rem;
  font-size: 0.85rem;
  color: var(--vp-c-text-2);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.haw-compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}

@media (max-width: 760px) {
  .haw-compare-grid {
    grid-template-columns: 1fr;
  }
}

.haw-col {
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  padding: 1rem;
  background: var(--vp-c-bg);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}

.haw-col-naive {
  border-top: 3px solid #dc2626;
}

.haw-col-hardened {
  border-top: 3px solid #16a34a;
}

.haw-col-muted {
  border-top: 3px solid #d97706;
}

.haw-col-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.8rem;
}

.haw-col-name {
  font-weight: 700;
  font-size: 0.94rem;
  color: var(--vp-c-text-1);
}

.haw-badge {
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.18rem 0.55rem;
  border-radius: 999px;
}

.haw-badge-bad {
  background: rgba(220, 38, 38, 0.12);
  color: #dc2626;
}

.haw-badge-good {
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}

.dark .haw-badge-bad {
  color: #f87171;
}

.dark .haw-badge-good {
  color: #4ade80;
}

.haw-steps {
  list-style: none;
  padding: 0;
  margin: 0 0 0.9rem;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.haw-step {
  display: flex;
  align-items: flex-start;
  gap: 0.55rem;
  font-size: 0.86rem;
  line-height: 1.5;
  padding: 0.45rem 0.6rem;
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.haw-step-num {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  font-family: var(--vp-font-family-mono);
  font-size: 0.72rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-border);
  color: var(--vp-c-text-2);
}

.haw-step.state-fault {
  border-left: 3px solid #d97706;
}

.haw-step.state-bad {
  border-left: 3px solid #dc2626;
}

.haw-step.state-guard {
  border-left: 3px solid var(--vp-c-brand-1);
}

.haw-step.state-good {
  border-left: 3px solid #16a34a;
}

.haw-outcome {
  font-size: 0.84rem;
  padding: 0.6rem 0.75rem;
  border-radius: 6px;
  font-family: var(--vp-font-family-mono);
  line-height: 1.45;
}

.outcome-bad {
  background: rgba(220, 38, 38, 0.08);
  color: #b91c1c;
}

.outcome-good {
  background: rgba(22, 163, 74, 0.08);
  color: #15803d;
}

.dark .outcome-bad {
  color: #fca5a5;
}

.dark .outcome-good {
  color: #86efac;
}

.haw-stage-foot {
  margin-top: 1.1rem;
  padding-top: 0.9rem;
  border-top: 1px solid var(--vp-c-divider);
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
}

.haw-link-btn {
  display: inline-flex;
  align-items: center;
  font-size: 0.84rem;
  font-weight: 600;
  padding: 0.42rem 0.8rem;
  border-radius: 7px;
  text-decoration: none;
  background: var(--vp-c-brand-1);
  color: #ffffff !important;
}

.haw-link-btn.secondary {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1) !important;
  border: 1px solid var(--vp-c-border);
}
</style>
