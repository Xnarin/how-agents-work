import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { COST_LEDGER_PATH, ensureDir } from './env.mjs';
import {
  BudgetError,
  DEFAULT_BUDGET_DB_PATH,
  REGISTERED_MODEL_PRICING,
  SqliteBudgetGuard,
  estimateStrictCostUsd,
  estimateWorstCaseCostUsd,
  getStrictModelPricing,
  validateBudgetLimit,
} from './budget.mjs';

export { BudgetError, REGISTERED_MODEL_PRICING, SqliteBudgetGuard, getStrictModelPricing, validateBudgetLimit };

const GLOBAL_USAGE_LEDGER = path.join(os.homedir(), '.claude_usage.jsonl');
const PROJECT_NAME = process.env.USAGE_PROJECT_NAME || 'Gitself';

let defaultBudgetGuard = null;
function getDefaultBudgetGuard() {
  if (!defaultBudgetGuard) {
    defaultBudgetGuard = new SqliteBudgetGuard(DEFAULT_BUDGET_DB_PATH);
  }
  return defaultBudgetGuard;
}

export function estimateCostUsd(model, usage = {}) {
  return estimateStrictCostUsd(model, usage);
}

export function getTotalSpentUsd() {
  if (!fs.existsSync(COST_LEDGER_PATH)) return 0;
  const lines = fs.readFileSync(COST_LEDGER_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  let total = 0;
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      total += Number(row.costUsd || 0);
    } catch {
      // ignore malformed line
    }
  }
  return Number(total.toFixed(4));
}

function formatLocalTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function appendGlobalClaudeUsage(entry) {
  try {
    const rec = {
      time: formatLocalTime(),
      project: PROJECT_NAME,
      model: entry.model,
      in: entry.inputTokens || 0,
      out: entry.outputTokens || 0,
      cache_read: entry.cacheReadTokens || 0,
      cache_write: entry.cacheWriteTokens || 0,
      usd: entry.costUsd,
    };
    fs.appendFileSync(GLOBAL_USAGE_LEDGER, JSON.stringify(rec) + '\n', 'utf8');
  } catch (err) {
    console.warn(`(글로벌 사용량 장부 ~/.claude_usage.jsonl 기록 스킵: ${err.message})`);
  }
}

function recordCost(entry) {
  ensureDir(path.dirname(COST_LEDGER_PATH));
  fs.appendFileSync(COST_LEDGER_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  if (entry.backend === 'api') {
    appendGlobalClaudeUsage(entry);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MAX_RETRY_HINT_MS = 60_000;
const RETRYABLE_STREAM_ERRORS = new Set(['overloaded_error', 'api_error', 'rate_limit_error']);
export const VALID_STOP_REASONS = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
]);

export function isRetryableStatus(status) {
  return status === 408 || status === 429 || status === 529 || (status >= 500 && status !== 501 && status !== 505);
}

export function computeRetryDelayMs(attempt, headers, rand = Math.random) {
  const backoff = Math.min(MAX_RETRY_HINT_MS, 2000 * 2 ** (attempt - 1));
  let hintMs = null;
  if (headers && typeof headers.get === 'function') {
    const rawMs = headers.get('retry-after-ms');
    if (rawMs !== null) {
      const parsed = Number(rawMs);
      if (Number.isFinite(parsed) && parsed >= 0) hintMs = parsed;
    }
    if (hintMs === null) {
      const raw = headers.get('retry-after');
      if (raw !== null) {
        const sec = Number(raw);
        if (Number.isFinite(sec) && sec >= 0) {
          hintMs = sec * 1000;
        } else {
          const at = Date.parse(raw);
          if (!Number.isNaN(at)) hintMs = Math.max(0, at - Date.now());
        }
      }
    }
  }
  if (hintMs !== null && (hintMs < MAX_RETRY_HINT_MS || hintMs < backoff)) {
    return hintMs + Math.floor(rand() * 250);
  }
  return Math.floor(backoff / 2 + rand() * (backoff / 2));
}

export class StreamError extends Error {
  constructor(message, { retryable = false, usage = null, actualModel = null, code = 'STREAM_ERROR' } = {}) {
    super(message);
    this.name = 'StreamError';
    this.retryable = retryable;
    this.usage = usage;
    this.actualModel = actualModel;
    this.code = code;
  }
}

export async function consumeAnthropicStream(res, fallbackModel, { idleTimeoutMs = 120_000 } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let text = '';
  let actualModel = fallbackModel;
  let stopReason = null;
  let sawMessageStop = false;
  const seenEventIds = new Set();
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  const processEventBlock = (rawEvent) => {
    const lines = rawEvent.split(/\r?\n/);
    let eventId = null;
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('id:')) {
        const val = line.slice(3).trim();
        if (val) eventId = val;
      } else if (line.startsWith('data:')) {
        const rawVal = line.slice(5);
        dataLines.push(rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal);
      }
    }
    if (!dataLines.length) return;
    if (eventId !== null) {
      if (seenEventIds.has(eventId)) return;
      seenEventIds.add(eventId);
    }
    const payloadStr = dataLines.join('\n');
    if (payloadStr === '[DONE]') return;

    let evt;
    try {
      evt = JSON.parse(payloadStr);
    } catch (parseErr) {
      throw new StreamError(`Malformed JSON in Anthropic SSE payload: ${parseErr.message}`, {
        retryable: true,
        usage: { ...usage },
        actualModel,
        code: 'STREAM_MALFORMED_SSE_JSON',
      });
    }

    if (evt.type === 'message_start' && evt.message) {
      if (evt.message.model) actualModel = evt.message.model;
      if (evt.message.usage) {
        usage.input_tokens = evt.message.usage.input_tokens || 0;
        usage.cache_creation_input_tokens = evt.message.usage.cache_creation_input_tokens || 0;
        usage.cache_read_input_tokens = evt.message.usage.cache_read_input_tokens || 0;
        if (evt.message.usage.output_tokens) usage.output_tokens = evt.message.usage.output_tokens;
      }
    } else if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
      text += evt.delta.text || '';
    } else if (evt.type === 'message_delta') {
      if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
      if (evt.usage?.output_tokens != null) usage.output_tokens = evt.usage.output_tokens;
    } else if (evt.type === 'message_stop') {
      sawMessageStop = true;
    } else if (evt.type === 'error') {
      const errType = evt.error?.type || '';
      throw new StreamError(`Anthropic stream error: ${JSON.stringify(evt.error || evt)}`, {
        retryable: RETRYABLE_STREAM_ERRORS.has(errType),
        usage: { ...usage },
        actualModel,
        code: errType || 'STREAM_API_ERROR',
      });
    }
  };

  const readWithIdleTimeout = () => {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return reader.read();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reader.cancel().catch(() => {});
        reject(
          new StreamError(`Anthropic stream idle timeout (${idleTimeoutMs}ms)`, {
            retryable: true,
            usage: { ...usage },
            actualModel,
            code: 'STREAM_IDLE_TIMEOUT',
          })
        );
      }, idleTimeoutMs);
      reader.read().then(
        (chunk) => {
          clearTimeout(timer);
          resolve(chunk);
        },
        (err) => {
          clearTimeout(timer);
          reject(
            new StreamError(`Anthropic stream read error: ${err.message}`, {
              retryable: true,
              usage: { ...usage },
              actualModel,
              code: 'STREAM_READ_ERROR',
            })
          );
        }
      );
    });
  };

  while (true) {
    const { done, value } = await readWithIdleTimeout();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
      const rawEvent = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      processEventBlock(rawEvent);
    }
  }

  // Flush remaining bytes/trailing event block in case the stream ended without a final \n\n
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const rawEvent of buffer.split(/\r?\n\r?\n/)) {
      if (rawEvent.trim()) processEventBlock(rawEvent);
    }
  }

  if (!sawMessageStop) {
    throw new StreamError('Anthropic stream ended without message_stop (truncated response)', {
      retryable: true,
      usage: { ...usage },
      actualModel,
      code: 'STREAM_TRUNCATED',
    });
  }

  if (!stopReason || !VALID_STOP_REASONS.has(stopReason)) {
    throw new StreamError(
      `Anthropic stream ended without a valid explicit stop_reason (got: ${String(stopReason)})`,
      {
        retryable: true,
        usage: { ...usage },
        actualModel,
        code: 'STREAM_NO_STOP_REASON',
      }
    );
  }

  return { text, usage, stopReason, actualModel };
}

export async function callAnthropicApi({
  systemPrompt,
  userPrompt,
  model,
  maxTokens,
  taskLabel = 'llm-call',
  budgetLimitUsd,
  budgetGuard = null,
  budgetScope = 'default',
  globalBudgetScope = null,
  globalBudgetLimitUsd = null,
  maxRetries = 5,
  idleTimeoutMs = 120_000,
  totalTimeoutMs = 15 * 60_000,
  temperature = undefined,
  apiKey = process.env.ANTHROPIC_API_KEY,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  skipCostLedger = false,
}) {
  // Fail-closed validation BEFORE any network call or reservation
  const validatedBudgetUsd = validateBudgetLimit(budgetLimitUsd, 'budgetLimitUsd');
  const validatedGlobalBudgetUsd =
    globalBudgetScope || (globalBudgetLimitUsd !== null && globalBudgetLimitUsd !== undefined)
      ? validateBudgetLimit(globalBudgetLimitUsd, 'globalBudgetLimitUsd')
      : null;
  getStrictModelPricing(model, budgetGuard?.customPricing || null);

  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다. .env 파일을 생성하거나 --backend claude-cli 옵션을 사용하세요.');
  }

  const guard = budgetGuard || getDefaultBudgetGuard();
  const worstCaseUsd = estimateWorstCaseCostUsd({
    model,
    systemPrompt,
    userPrompt,
    maxTokens,
    cacheWrite: true,
    customPricing: guard.customPricing || null,
  });

  const body = {
    model,
    max_tokens: maxTokens,
    stream: true,
    ...(temperature !== undefined ? { temperature } : {}),
    system: [
      {
        type: 'text',
        text: systemPrompt,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: userPrompt,
      },
    ],
  };

  const callStartMs = Date.now();
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    // Atomically reserve worst-case cost in SQLite BEFORE EVERY attempt (including retries)
    const reservation = guard.reserve({
      scope: budgetScope,
      limitUsd: validatedBudgetUsd,
      globalScope: globalBudgetScope,
      globalLimitUsd: validatedGlobalBudgetUsd,
      taskLabel,
      model,
      attempt,
      worstCaseUsd,
    });

    const controller = new AbortController();
    const totalTimer = setTimeout(() => controller.abort(new Error(`total timeout (${totalTimeoutMs}ms)`)), totalTimeoutMs);

    try {
      const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (res.ok) {
        const { text, usage, stopReason, actualModel } = await consumeAnthropicStream(res, model, { idleTimeoutMs });
        const pricingTable = guard.customPricing || REGISTERED_MODEL_PRICING;
        const pricingModel = pricingTable[actualModel] ? actualModel : model;
        const costUsd = estimateStrictCostUsd(pricingModel, usage, guard.customPricing || null);
        guard.settle(reservation.reservationId, {
          actualCostUsd: costUsd,
          usage,
          reason: 'completed',
        });
        if (!skipCostLedger) {
          recordCost({
            backend: 'api',
            taskLabel,
            model: actualModel,
            inputTokens: usage.input_tokens || 0,
            cacheWriteTokens: usage.cache_creation_input_tokens || 0,
            cacheReadTokens: usage.cache_read_input_tokens || 0,
            outputTokens: usage.output_tokens || 0,
            costUsd,
          });
        }
        return {
          text,
          usage,
          costUsd,
          stopReason,
          actualModel,
          latencyMs: Date.now() - callStartMs,
          attempts: attempt,
        };
      }

      const errText = await res.text();
      // Confirmed HTTP error response from Anthropic before stream generation -> settle at $0
      guard.settle(reservation.reservationId, {
        actualCostUsd: 0,
        reason: `http_${res.status}`,
      });
      lastError = new Error(`Anthropic API 오류 (${res.status}): ${errText.slice(0, 600)}`);
      if (!isRetryableStatus(res.status) || attempt === maxRetries) {
        throw lastError;
      }
      const delayMs = computeRetryDelayMs(attempt, res.headers);
      console.warn(`[retry ${attempt}/${maxRetries}] ${taskLabel} (${res.status}) — ${(delayMs / 1000).toFixed(1)}초 후 재시도`);
      await sleepImpl(delayMs);
    } catch (err) {
      if (err instanceof BudgetError) {
        throw err;
      }
      // Billing is uncertain on abort / timeout / transport error / mid-stream cut -> hold reservation!
      let partialCost = null;
      if (err instanceof StreamError && err.usage && (err.usage.input_tokens > 0 || err.usage.output_tokens > 0)) {
        const pricingTable = guard.customPricing || REGISTERED_MODEL_PRICING;
        const billedModel = pricingTable[err.actualModel] ? err.actualModel : model;
        partialCost = estimateStrictCostUsd(billedModel, err.usage, guard.customPricing || null);
        if (!skipCostLedger) {
          recordCost({
            backend: 'api',
            taskLabel: `${taskLabel}:partial-error`,
            model: err.actualModel || model,
            inputTokens: err.usage.input_tokens || 0,
            cacheWriteTokens: err.usage.cache_creation_input_tokens || 0,
            cacheReadTokens: err.usage.cache_read_input_tokens || 0,
            outputTokens: err.usage.output_tokens || 0,
            costUsd: partialCost,
            partial: true,
          });
        }
      }
      guard.holdUncertain(reservation.reservationId, {
        partialCostUsd: partialCost,
        usage: err instanceof StreamError ? err.usage : null,
        reason: err?.code || err?.name || 'uncertain_error',
      });
      lastError = err;
      const isRetryableErr =
        (err instanceof StreamError && err.retryable) ||
        err?.name === 'TypeError' ||
        err?.name === 'AbortError';
      if (!isRetryableErr || attempt === maxRetries) {
        throw err;
      }
      const delayMs = computeRetryDelayMs(attempt, null);
      console.warn(
        `[retry ${attempt}/${maxRetries}] ${taskLabel} (${err.code || err.name}) — ${(delayMs / 1000).toFixed(1)}초 후 재시도`
      );
      await sleepImpl(delayMs);
    } finally {
      clearTimeout(totalTimer);
    }
  }
  throw lastError ?? new Error('재시도 루프가 응답 없이 종료되었습니다.');
}

async function callClaudeCli({ systemPrompt, userPrompt, model, taskLabel }) {
  return new Promise((resolve, reject) => {
    const combinedPrompt = `<SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</SYSTEM_INSTRUCTIONS>\n\n${userPrompt}`;
    const cliArgs = ['-p', '--output-format', 'text'];
    if (model) {
      cliArgs.push('--model', model);
    }

    const child = spawn('claude', cliArgs, {
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (chunk) => {
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errChunks.push(chunk);
    });
    child.stdin.on('error', (err) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
      reject(new Error(`claude CLI stdin 오류: ${err.message}`));
    });
    child.on('error', (err) => reject(new Error(`claude CLI 실행 실패: ${err.message}`)));
    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        return reject(new Error(`claude CLI 비정상 종료 (code=${code}, signal=${signal ?? 'none'}): ${stderr.slice(0, 500)}`));
      }
      recordCost({
        backend: 'claude-cli',
        taskLabel,
        model: model || 'default',
        inputTokens: Math.round(Buffer.byteLength(combinedPrompt, 'utf8') / 4),
        outputTokens: Math.round(Buffer.byteLength(stdout, 'utf8') / 4),
        costUsd: 0,
        estimated: true,
      });
      resolve({ text: stdout.trim(), usage: {}, costUsd: 0, stopReason: 'unknown' });
    });

    child.stdin.write(combinedPrompt, 'utf8');
    child.stdin.end();
  });
}

export async function callClaude({
  systemPrompt,
  userPrompt,
  model,
  maxTokens = 8192,
  taskLabel = 'llm-call',
  backend = process.env.LLM_BACKEND || 'api',
  budgetLimitUsd = process.env.BUDGET_LIMIT_USD,
  budgetGuard = null,
  budgetScope = 'default',
  globalBudgetScope = null,
  globalBudgetLimitUsd = null,
  temperature = undefined,
  maxRetries = 5,
  idleTimeoutMs = 120_000,
  totalTimeoutMs = 15 * 60_000,
  apiKey = process.env.ANTHROPIC_API_KEY,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  skipCostLedger = false,
}) {
  if (backend === 'claude-cli') {
    return callClaudeCli({ systemPrompt, userPrompt, model, taskLabel });
  }
  return callAnthropicApi({
    systemPrompt,
    userPrompt,
    model,
    maxTokens,
    taskLabel,
    budgetLimitUsd,
    budgetGuard,
    budgetScope,
    globalBudgetScope,
    globalBudgetLimitUsd,
    temperature,
    maxRetries,
    idleTimeoutMs,
    totalTimeoutMs,
    apiKey,
    fetchImpl,
    sleepImpl,
    skipCostLedger,
  });
}

export function extractJsonObject(rawText) {
  const src = String(rawText ?? '');
  let pos = 0;

  // String-aware balanced-brace scanner: ignores nested ``` fences and {/} inside JSON string literals.
  while ((pos = src.indexOf('{', pos)) !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let i = pos; i < src.length; i++) {
      const ch = src[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }

    if (end !== -1) {
      const slice = src.slice(pos, end + 1);
      try {
        return JSON.parse(slice);
      } catch {
        // False-positive brace pair in surrounding prose — keep scanning from next '{'
      }
    }
    pos++;
  }

  throw new Error('응답에서 완결된 JSON 객체를 찾을 수 없습니다.');
}
