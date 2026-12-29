import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateHistoryTokens, trimHistory } from '../src/history_trimmer.mjs';

function assertValidToolPairing(messages) {
  const openCalls = new Set();
  const seenCalls = new Set();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        openCalls.add(tc.id);
        seenCalls.add(tc.id);
      }
    } else if (m.role === 'tool') {
      assert.ok(seenCalls.has(m.toolCallId), `Orphaned tool result with no preceding assistant toolCall: ${m.toolCallId}`);
      openCalls.delete(m.toolCallId);
    } else if (m.role === 'user' || m.role === 'assistant') {
      assert.equal(openCalls.size, 0, `Dangling assistant toolCalls without tool results before next turn: ${[...openCalls].join(',')}`);
    }
  }
  assert.equal(openCalls.size, 0, `Unclosed trailing toolCalls without matching tool results: ${[...openCalls].join(',')}`);
}

test('hidden: trimming drops assistant(toolCalls) + tool(result) together so no orphaned tool message remains', () => {
  const msgs = [
    { role: 'system', content: 'Sys' },
    { role: 'user', content: 'Check weather in Seoul and Tokyo.' },
    {
      role: 'assistant',
      content: 'Calling weather tool.',
      toolCalls: [{ id: 'tc-1', name: 'weather', arguments: '{"city":"Seoul"}' }],
    },
    { role: 'tool', toolCallId: 'tc-1', content: '{"temp":22}' },
    { role: 'assistant', content: 'Seoul is 22C.' },
    { role: 'user', content: 'Thanks!' },
    { role: 'assistant', content: 'Welcome!' },
  ];

  // Budget intentionally falls right in the middle of the assistant(tc-1) + tool(tc-1) pair:
  // enough for system + tool(tc-1) + final 3 messages, NOT enough for assistant(tc-1) too!
  const midPairBudget = estimateHistoryTokens([msgs[0], msgs[3], msgs[4], msgs[5], msgs[6]]) + 1;
  const trimmed = trimHistory(msgs, { maxTokens: midPairBudget, preserveSystem: true });

  assert.ok(estimateHistoryTokens(trimmed) <= midPairBudget);
  assertValidToolPairing(trimmed);
  assert.equal(trimmed[0].role, 'system');
  assert.equal(trimmed.some((m) => m.role === 'tool'), false, 'must drop orphaned tool result when its assistant toolCall was dropped');
  assert.equal(trimmed.at(-1).content, 'Welcome!');
});

test('hidden: multi-tool fan-out (1 assistant -> 2 tool results) is treated as one indivisible group', () => {
  const msgs = [
    { role: 'system', content: 'Sys' },
    { role: 'user', content: 'Compare A and B' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c1', name: 'get_price', arguments: '{"item":"A"}' },
        { id: 'c2', name: 'get_price', arguments: '{"item":"B"}' },
      ],
    },
    { role: 'tool', toolCallId: 'c1', content: '{"price":100}' },
    { role: 'tool', toolCallId: 'c2', content: '{"price":200}' },
    { role: 'assistant', content: 'B costs more.' },
    { role: 'user', content: 'OK' },
  ];

  // Budget fits system + tool(c2) + last 2 msgs, splitting the 2-tool fan-out group
  const splitFanoutBudget = estimateHistoryTokens([msgs[0], msgs[4], msgs[5], msgs[6]]) + 2;
  const trimmed = trimHistory(msgs, { maxTokens: splitFanoutBudget, preserveSystem: true });

  assert.ok(estimateHistoryTokens(trimmed) <= splitFanoutBudget);
  assertValidToolPairing(trimmed);
  assert.equal(trimmed.some((m) => m.role === 'tool'), false, 'partial multi-tool results must not survive without parent assistant');
  assert.equal(trimmed.at(-1).content, 'OK');
});

test('hidden: keeps intact newest tool_call + tool_result group when budget permits full group', () => {
  const msgs = [
    { role: 'system', content: 'Sys' },
    { role: 'user', content: 'Very old turn with lots of words that should be dropped cleanly.' },
    { role: 'assistant', content: 'Very old reply with lots of words that should be dropped cleanly.' },
    { role: 'user', content: 'Run search' },
    { role: 'assistant', content: '', toolCalls: [{ id: 's1', name: 'search', arguments: '{"q":"ai"}' }] },
    { role: 'tool', toolCallId: 's1', content: '["result"]' },
    { role: 'assistant', content: 'Found result.' },
  ];
  const exactBudget = estimateHistoryTokens([msgs[0], msgs[3], msgs[4], msgs[5], msgs[6]]);
  const trimmed = trimHistory(msgs, { maxTokens: exactBudget, preserveSystem: true });
  assert.ok(estimateHistoryTokens(trimmed) <= exactBudget);
  assertValidToolPairing(trimmed);
  assert.equal(trimmed.some((m) => m.role === 'tool' && m.toolCallId === 's1'), true);
});

test('hidden: does not mutate input messages array or nested objects and honors preserveSystem=false', () => {
  const msgs = [
    { role: 'system', content: 'Long system prompt text' },
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'World' },
  ];
  const snapshot = structuredClone(msgs);
  const budget = estimateHistoryTokens([msgs[1], msgs[2]]);
  const trimmed = trimHistory(msgs, { maxTokens: budget, preserveSystem: false });
  assert.deepEqual(msgs, snapshot, 'input messages must never be mutated');
  assert.equal(trimmed.some((m) => m.role === 'system'), false);
  assert.equal(trimmed.length, 2);
});
