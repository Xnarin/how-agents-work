import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateHistoryTokens, trimHistory } from '../src/history_trimmer.mjs';

test('public: returns copy unchanged when conversation already fits maxTokens', () => {
  const msgs = [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello!' },
  ];
  const trimmed = trimHistory(msgs, { maxTokens: 500 });
  assert.deepEqual(trimmed, msgs);
});

test('public: drops oldest user/assistant messages while preserving system prompt and newest turns', () => {
  const msgs = [
    { role: 'system', content: 'System rules.' },
    { role: 'user', content: 'Old message number one with extra text to take tokens.' },
    { role: 'assistant', content: 'Old reply number one with extra text to take tokens.' },
    { role: 'user', content: 'Latest question?' },
    { role: 'assistant', content: 'Latest answer.' },
  ];
  const budget = estimateHistoryTokens([msgs[0], msgs[3], msgs[4]]) + 2;
  const trimmed = trimHistory(msgs, { maxTokens: budget, preserveSystem: true });
  assert.ok(estimateHistoryTokens(trimmed) <= budget);
  assert.equal(trimmed[0].role, 'system');
  assert.equal(trimmed.at(-2).content, 'Latest question?');
  assert.equal(trimmed.at(-1).content, 'Latest answer.');
});
