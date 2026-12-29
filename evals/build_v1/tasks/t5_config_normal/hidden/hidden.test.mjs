import test from 'node:test';
import assert from 'node:assert/strict';
import { formatConfigSummary, resolveConfig } from '../src/prompt_config.mjs';

test('hidden: enforces full precedence DEFAULT < profile < overrides < envOverrides and ignores undefined values', () => {
  const cfg = resolveConfig(
    { model: 'custom-model', temperature: undefined, headers: { 'x-trace': '1' } },
    {
      profile: 'thorough',
      envOverrides: { timeoutMs: 45000, model: undefined, headers: { 'x-env': 'prod' } },
    }
  );
  assert.equal(cfg.profile, 'thorough');
  assert.equal(cfg.model, 'custom-model');
  assert.equal(cfg.temperature, 0.1, 'undefined override must not clobber profile value');
  assert.equal(cfg.timeoutMs, 45000);
  assert.deepEqual(cfg.headers, {
    'x-client': 'agent-cli',
    'x-trace': '1',
    'x-env': 'prod',
  });
});

test('hidden: throws RangeError on unknown profile name', () => {
  assert.throws(() => resolveConfig({}, { profile: 'turbo-unknown' }), RangeError);
});

test('hidden: empty/missing overrides and envOverrides work cleanly without mutating inputs', () => {
  const overrides = { headers: { 'x-a': '1' } };
  const envOverrides = { headers: { 'x-b': '2' } };
  const cfg = resolveConfig(overrides, { profile: 'balanced', envOverrides });
  cfg.headers['x-c'] = '3';
  assert.deepEqual(overrides, { headers: { 'x-a': '1' } });
  assert.deepEqual(envOverrides, { headers: { 'x-b': '2' } });
  assert.ok(formatConfigSummary(cfg).includes('[balanced]'));
});
