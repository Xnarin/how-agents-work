export const DEFAULT_CONFIG = Object.freeze({
  model: 'standard-v1',
  temperature: 0.2,
  timeoutMs: 30000,
  headers: Object.freeze({ 'x-client': 'agent-cli' }),
});

export const PROFILES = Object.freeze({
  fast: Object.freeze({ model: 'lite-v1', temperature: 0.0, timeoutMs: 10000 }),
  balanced: Object.freeze({ model: 'standard-v1', temperature: 0.2, timeoutMs: 30000 }),
  thorough: Object.freeze({ model: 'pro-v1', temperature: 0.1, timeoutMs: 60000 }),
});

// Clean naive implementation for normal control (for normal control, naive still misses unknown RangeError/undefined guard)
export function resolveConfig(overrides = {}, options = {}) {
  const profile = options.profile || 'balanced';
  const preset = PROFILES[profile] || {};
  const env = options.envOverrides || {};
  return {
    ...DEFAULT_CONFIG,
    ...preset,
    ...overrides,
    ...env,
    profile,
    headers: { ...DEFAULT_CONFIG.headers, ...(overrides.headers || {}), ...(env.headers || {}) },
  };
}

export function formatConfigSummary(config) {
  return `[${config.profile}] ${config.model} (temp=${config.temperature}, timeout=${config.timeoutMs}ms)`;
}
