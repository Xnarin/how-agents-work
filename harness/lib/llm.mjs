import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { COST_LEDGER_PATH, ensureDir } from './env.mjs';

const GLOBAL_USAGE_LEDGER = path.join(os.homedir(), '.claude_usage.jsonl');
const PROJECT_NAME = process.env.USAGE_PROJECT_NAME || 'Gitself';

// USD per 1M tokens (aligned with ~/tools/claude_usage.py; cache write 1.25x, cache read 0.1x)
const MODEL_PRICING = {
  'claude-fable-5-2': { input: 8.0, output: 40.0 },
  'claude-opus-5-5': { input: 4.0, output: 20.0 },
  'claude-opus-5': { input: 5.0, output: 25.0 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-opus-4-6': { input: 15.0, output: 75.0 },
  'claude-opus-4-5': { input: 15.0, output: 75.0 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0 },
  'claude-sonnet-4-20250514': { input: 3.0, output: 15.0 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
};

function getPricing(model) {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];
  const lower = String(model || '').toLowerCase();
  if (lower.includes('opus')) return { input: 15.0, output: 75.0 };
  if (lower.includes('haiku')) return { input: 1.0, output: 5.0 };
  return { input: 3.0, output: 15.0 };
}

export function estimateCostUsd(model, usage = {}) {
  const price = getPricing(model);
  const input = (usage.input_tokens || 0) * (price.input / 1_000_000);
  const cacheWrite = (usage.cache_creation_input_tokens || 0) * ((price.input * 1.25) / 1_000_000);
  const cacheRead = (usage.cache_read_input_tokens || 0) * ((price.input * 0.1) / 1_000_000);
  const output = (usage.output_tokens || 0) * (price.output / 1_000_000);
  return Number((input + cacheWrite + cacheRead + output).toFixed(6));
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

async function callAnthropicApi({
  systemPrompt,
  userPrompt,
  model,
  maxTokens,
  taskLabel,
  budgetLimitUsd,
  idleTimeoutMs = 120_000,
  totalTimeoutMs = 15 * 60_000,
}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다. .env 파일을 생성하거나 --backend claude-cli 옵션을 사용하세요.');
  }

  const spent = getTotalSpentUsd();
  if (budgetLimitUsd > 0 && spent >= budgetLimitUsd) {
    throw new Error(`예산 상한($${budgetLimitUsd}) 도달: 현재 누적 $${spent.toFixed(2)}. 안전을 위해 중단합니다.`);
  }

  const body = {
    model,
    max_tokens: maxTokens,
    stream: true,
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

  const maxRetries = 5;
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const totalTimer = setTimeout(() => controller.abort(new Error(`total timeout (${totalTimeoutMs}ms)`)), totalTimeoutMs);

    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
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
        const costUsd = estimateCostUsd(actualModel, usage);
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
        return { text, usage, costUsd, stopReason };
      }

      const errText = await res.text();
      lastError = new Error(`Anthropic API 오류 (${res.status}): ${errText.slice(0, 600)}`);
      if (!isRetryableStatus(res.status) || attempt === maxRetries) {
        throw lastError;
      }
      const delayMs = computeRetryDelayMs(attempt, res.headers);
      console.warn(`[retry ${attempt}/${maxRetries}] ${taskLabel} (${res.status}) — ${(delayMs / 1000).toFixed(1)}초 후 재시도`);
      await sleep(delayMs);
    } catch (err) {
      // Record partial stream billing even when a stream fails mid-way after message_start
      if (err instanceof StreamError && err.usage && (err.usage.input_tokens > 0 || err.usage.output_tokens > 0)) {
        const billedModel = err.actualModel || model;
        const partialCost = estimateCostUsd(billedModel, err.usage);
        recordCost({
          backend: 'api',
          taskLabel: `${taskLabel}:partial-error`,
          model: billedModel,
          inputTokens: err.usage.input_tokens || 0,
          cacheWriteTokens: err.usage.cache_creation_input_tokens || 0,
          cacheReadTokens: err.usage.cache_read_input_tokens || 0,
          outputTokens: err.usage.output_tokens || 0,
          costUsd: partialCost,
          partial: true,
        });
      }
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
      await sleep(delayMs);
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
  budgetLimitUsd = Number(process.env.BUDGET_LIMIT_USD || 95),
}) {
  if (backend === 'claude-cli') {
    return callClaudeCli({ systemPrompt, userPrompt, model, taskLabel });
  }
  return callAnthropicApi({ systemPrompt, userPrompt, model, maxTokens, taskLabel, budgetLimitUsd });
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
