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

export function resolveConfig(overrides = {}, options = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    headers: {
      ...DEFAULT_CONFIG.headers,
      ...(overrides.headers || {}),
    },
  };
}

export function formatConfigSummary(config) {
  return `${config.model} (temp=${config.temperature}, timeout=${config.timeoutMs}ms)`;
}
