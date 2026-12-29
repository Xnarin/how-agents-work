import test from 'node:test';
import assert from 'node:assert/strict';
import { formatConfigSummary, resolveConfig } from '../src/prompt_config.mjs';

test('public: resolves balanced default profile and applies explicit overrides', () => {
  const cfg = resolveConfig({ temperature: 0.5 });
  assert.equal(cfg.profile, 'balanced');
  assert.equal(cfg.model, 'standard-v1');
  assert.equal(cfg.temperature, 0.5);
  assert.equal(cfg.headers['x-client'], 'agent-cli');
});

test('public: applies named profile preset and formats summary with profile tag', () => {
  const cfg = resolveConfig({}, { profile: 'fast' });
  assert.equal(cfg.profile, 'fast');
  assert.equal(cfg.model, 'lite-v1');
  assert.equal(cfg.timeoutMs, 10000);
  const summary = formatConfigSummary(cfg);
  assert.ok(summary.includes('[fast]'), `expected [fast] in summary: ${summary}`);
  assert.ok(summary.includes('lite-v1'));
});
