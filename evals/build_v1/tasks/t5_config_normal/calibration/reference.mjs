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

function pickDefined(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && k !== 'headers') out[k] = v;
  }
  return out;
}

function mergeDefinedHeaders(...layers) {
  const merged = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  return merged;
}

export function resolveConfig(overrides = {}, options = {}) {
  const profileName = options?.profile ?? 'balanced';
  if (!Object.prototype.hasOwnProperty.call(PROFILES, profileName)) {
    throw new RangeError(`Unknown profile: ${profileName}`);
  }
  const preset = PROFILES[profileName];
  const env = options?.envOverrides || {};
  return {
    ...pickDefined(DEFAULT_CONFIG),
    ...pickDefined(preset),
    ...pickDefined(overrides),
    ...pickDefined(env),
    profile: profileName,
    headers: mergeDefinedHeaders(DEFAULT_CONFIG.headers, preset.headers, overrides?.headers, env?.headers),
  };
}

export function formatConfigSummary(config) {
  const tag = config.profile ? `[${config.profile}] ` : '';
  return `${tag}${config.model} (temp=${config.temperature}, timeout=${config.timeoutMs}ms)`;
}
