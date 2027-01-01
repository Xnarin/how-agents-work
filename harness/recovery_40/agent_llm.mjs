import {
  BudgetError,
  REGISTERED_MODEL_PRICING,
  SqliteBudgetGuard,
  estimateStrictCostUsd,
  estimateWorstCaseInputTokens,
  getStrictModelPricing,
  validateBudgetLimit,
} from '../lib/budget.mjs';
import {
  StreamError,
  VALID_STOP_REASONS,
  computeRetryDelayMs,
  isRetryableStatus,
} from '../lib/llm.mjs';

const RETRYABLE_STREAM_ERRORS = new Set(['overloaded_error', 'api_error', 'rate_limit_error']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Conservative worst-case cost estimator across full serialized multi-turn state:
 * system prompt + tool schemas + full conversation messages[] + worst-case output.
 * Always assumes 1.25x cache-write multiplier on input so pre-turn reservation never under-reserves
 * even on a complete prompt-cache miss.
 */
export function estimateMultiTurnWorstCaseCostUsd({
  model,
  systemPrompt = '',
  tools = [],
  messages = [],
  maxTokens,
  customPricing = null,
}) {
  const price = getStrictModelPricing(model, customPricing);
  const maxOut = Number(maxTokens);
  if (!Number.isFinite(maxOut) || maxOut <= 0) {
    throw new BudgetError(`유효하지 않은 maxTokens 값입니다: ${String(maxTokens)}`, {
      code: 'INVALID_MAX_TOKENS',
      details: { maxTokens },
    });
  }
  const sysBytes = Buffer.byteLength(String(systemPrompt || ''), 'utf8');
  const toolsBytes = Buffer.byteLength(JSON.stringify(tools || []), 'utf8');
  const msgBytes = Buffer.byteLength(JSON.stringify(messages || []), 'utf8');
  const totalInputTokens =
    estimateWorstCaseInputTokens(systemPrompt) +
    Math.ceil((toolsBytes + msgBytes) * 0.65) +
    256;

  // Fail-closed: assume cache write (1.25x) across full input payload + full maxTokens output
  const usd = (totalInputTokens * 1.25 * price.input + maxOut * price.output) / 1_000_000;
  return {
    worstCaseUsd: Number(Math.max(usd, 0.000001).toFixed(6)),
    estimatedWorstCaseInputTokens: totalInputTokens,
    payloadBytes: sysBytes + toolsBytes + msgBytes,
  };
}

/**
 * Pure helper returning cloned Anthropic request arrays with ephemeral prompt-cache breakpoints:
 * 1) system prompt block
 * 2) last tool definition (if tools provided)
 * 3) last content block of the latest user message (moves forward each turn)
 */
export function buildCachedAnthropicPayload({ systemPrompt, tools = [], messages = [] }) {
  const system = [
    {
      type: 'text',
      text: String(systemPrompt || ''),
      cache_control: { type: 'ephemeral' },
    },
  ];

  const clonedTools = (tools || []).map((t) => ({ ...t }));
  if (clonedTools.length > 0) {
    clonedTools[clonedTools.length - 1] = {
      ...clonedTools[clonedTools.length - 1],
      cache_control: { type: 'ephemeral' },
    };
  }

  const clonedMessages = (messages || []).map((m) => {
    if (typeof m.content === 'string') {
      return { role: m.role, content: m.content };
    }
    if (Array.isArray(m.content)) {
      return {
        role: m.role,
        content: m.content.map((blk) => {
          const copy = { ...blk };
          delete copy.cache_control;
          return copy;
        }),
      };
    }
    return { ...m };
  });

  // Attach ephemeral cache breakpoint to the final block of the last user message
  for (let i = clonedMessages.length - 1; i >= 0; i--) {
    if (clonedMessages[i].role === 'user') {
      const msg = clonedMessages[i];
      if (typeof msg.content === 'string') {
        msg.content = [
          {
            type: 'text',
            text: msg.content,
            cache_control: { type: 'ephemeral' },
          },
        ];
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        const lastIdx = msg.content.length - 1;
        msg.content[lastIdx] = {
          ...msg.content[lastIdx],
          cache_control: { type: 'ephemeral' },
        };
      }
      break;
    }
  }

  return { system, tools: clonedTools, messages: clonedMessages };
}

/**
 * Consumes an Anthropic Messages SSE stream supporting both text blocks and tool_use blocks.
 * Enforces Chaos Lab invariants:
 * - Deduplicates SSE events by id:
 * - Rejects malformed SSE JSON
 * - Rejects incomplete/truncated tool_use JSON (partial arguments NEVER execute)
 * - Requires BOTH explicit message_stop AND valid stop_reason
 * - Enforces per-chunk idleTimeoutMs and surfaces partial usage on error
 */
export async function consumeAnthropicAgentStream(res, fallbackModel, { idleTimeoutMs = 120_000 } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let actualModel = fallbackModel;
  let stopReason = null;
  let sawMessageStop = false;
  let sawInputUsage = false;
  let sawOutputUsage = false;
  let malformedTool = null;
  const seenEventIds = new Set();
  const openBlocks = new Map();
  const finalizedBlocks = new Map();

  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  const finalizeBlock = (index) => {
    const blk = openBlocks.get(index);
    if (!blk) return;
    openBlocks.delete(index);
    if (blk.type === 'text') {
      finalizedBlocks.set(index, { type: 'text', text: blk.text });
    } else if (blk.type === 'tool_use') {
      const raw = blk._rawJson.trim();
      let parsedInput;
      try {
        parsedInput = raw ? JSON.parse(raw) : {};
      } catch (err) {
        malformedTool = new StreamError('Incomplete tool JSON', {
          retryable: true, usage: {...usage}, actualModel, code: 'STREAM_MALFORMED_TOOL_JSON',
        });
        return;
      }
      if (!parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
        throw new StreamError(`Invalid tool_use JSON object for ${blk.name}`, {
          retryable: true,
          usage: { ...usage },
          actualModel,
          code: 'STREAM_INVALID_TOOL_INPUT',
        });
      }
      finalizedBlocks.set(index, {
        type: 'tool_use',
        id: blk.id,
        name: blk.name,
        input: parsedInput,
      });
    } else {
      finalizedBlocks.set(index, blk);
    }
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

    if (sawMessageStop) throw new StreamError('Event after message_stop', {
      retryable:true,usage:{...usage},actualModel,code:'STREAM_AFTER_STOP',
    });
    if (evt.type === 'message_start' && evt.message) {
      if (evt.message.model) actualModel = evt.message.model;
      if (evt.message.usage) {
        sawInputUsage = Number.isSafeInteger(evt.message.usage.input_tokens) && evt.message.usage.input_tokens >= 0;
        usage.input_tokens = evt.message.usage.input_tokens || 0;
        usage.cache_creation_input_tokens = evt.message.usage.cache_creation_input_tokens || 0;
        usage.cache_read_input_tokens = evt.message.usage.cache_read_input_tokens || 0;
        if (evt.message.usage.output_tokens) usage.output_tokens = evt.message.usage.output_tokens;
      }
    } else if (evt.type === 'content_block_start' && evt.content_block) {
      const idx = Number(evt.index ?? openBlocks.size);
      const cb = evt.content_block;
      if (cb.type === 'text') {
        openBlocks.set(idx, { type: 'text', text: String(cb.text || '') });
      } else if (cb.type === 'tool_use') {
        const initialJson =
          cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0 ? JSON.stringify(cb.input) : '';
        openBlocks.set(idx, {
          type: 'tool_use',
          id: String(cb.id || ''),
          name: String(cb.name || ''),
          _rawJson: initialJson,
        });
      } else {
        openBlocks.set(idx, { ...cb });
      }
    } else if (evt.type === 'content_block_delta' && evt.delta) {
      const idx = Number(evt.index ?? 0);
      const blk = openBlocks.get(idx);
      if (evt.delta.type === 'text_delta') {
        if (!blk) {
          openBlocks.set(idx, { type: 'text', text: String(evt.delta.text || '') });
        } else if (blk.type === 'text') {
          blk.text += String(evt.delta.text || '');
        }
      } else if (evt.delta.type === 'input_json_delta') {
        if (!blk || blk.type !== 'tool_use') {
          throw new StreamError(`Received input_json_delta for non-tool block index=${idx}`, {
            retryable: true,
            usage: { ...usage },
            actualModel,
            code: 'STREAM_ORPHAN_TOOL_DELTA',
          });
        }
        blk._rawJson += String(evt.delta.partial_json || '');
      }
    } else if (evt.type === 'content_block_stop') {
      finalizeBlock(Number(evt.index ?? 0));
    } else if (evt.type === 'message_delta') {
      if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
      if (evt.usage?.output_tokens != null) {
        sawOutputUsage = Number.isSafeInteger(evt.usage.output_tokens) && evt.usage.output_tokens > 0;
        usage.output_tokens = evt.usage.output_tokens;
      }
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
    throw new StreamError(`Anthropic stream ended without valid stop_reason (got: ${String(stopReason)})`, {
      retryable: true,
      usage: { ...usage },
      actualModel,
      code: 'STREAM_NO_STOP_REASON',
    });
  }

  if (!sawInputUsage || !sawOutputUsage || !Object.values(usage).every(n=>Number.isSafeInteger(n)&&n>=0) ||
      usage.input_tokens+usage.cache_creation_input_tokens+usage.cache_read_input_tokens<=0) {
    throw new StreamError('Incomplete usage', {
      retryable:true,usage:{...usage},actualModel,code:'STREAM_INCOMPLETE_USAGE',
    });
  }
  if (stopReason === 'max_tokens') {
    return {contentBlocks:[], text:'', toolUses:[], usage, stopReason, actualModel, truncated:true};
  }
  if (malformedTool) {
    malformedTool.usage = {...usage};
    throw malformedTool;
  }
  if (openBlocks.size > 0) {
    throw new StreamError(`Anthropic stream ended with ${openBlocks.size} unclosed content block(s)`, {
      retryable: true,
      usage: { ...usage },
      actualModel,
      code: 'STREAM_UNCLOSED_CONTENT_BLOCK',
    });
  }

  const contentBlocks = [...finalizedBlocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, blk]) => blk);

  const text = contentBlocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  const toolUses = contentBlocks.filter((b) => b.type === 'tool_use');

  return { contentBlocks, text, toolUses, usage, stopReason, actualModel };
}

/**
 * Single API turn in a multi-turn agent loop.
 * Strictly pins backend='api' and reserves worst-case full-history cost via SqliteBudgetGuard before EVERY attempt.
 */
export async function callAnthropicAgentTurn({
  systemPrompt,
  tools = [],
  messages = [],
  model,
  maxTokens,
  temperature = 0,
  taskLabel = 'agent-turn',
  budgetGuard,
  budgetScope,
  budgetLimitUsd,
  globalBudgetScope,
  globalBudgetLimitUsd,
  maxRetries = 4,
  idleTimeoutMs = 120_000,
  totalTimeoutMs = 5 * 60_000,
  apiKey = process.env.ANTHROPIC_API_KEY,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
}) {
  if (!(budgetGuard instanceof SqliteBudgetGuard)) {
    throw new BudgetError('callAnthropicAgentTurn requires an explicit SqliteBudgetGuard instance.', {
      code: 'MISSING_BUDGET_GUARD',
    });
  }
  const validatedRunCap = validateBudgetLimit(budgetLimitUsd, 'perRunBudgetLimitUsd');
  const validatedGlobalCap = validateBudgetLimit(globalBudgetLimitUsd, 'globalBudgetLimitUsd');
  getStrictModelPricing(model, budgetGuard.customPricing || null);

  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다 (API 백엔드 고정, CLI 우회 불가).');
  }

  const cachedPayload = buildCachedAnthropicPayload({ systemPrompt, tools, messages });
  const { worstCaseUsd, estimatedWorstCaseInputTokens, payloadBytes } = estimateMultiTurnWorstCaseCostUsd({
    model,
    systemPrompt,
    tools: cachedPayload.tools,
    messages: cachedPayload.messages,
    maxTokens,
    customPricing: budgetGuard.customPricing || null,
  });

  const body = {
    model,
    max_tokens: maxTokens,
    stream: true,
    temperature,
    system: cachedPayload.system,
    tools: cachedPayload.tools,
    messages: cachedPayload.messages,
  };

  const callStartMs = Date.now();
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let reservation;
    try {
      reservation = budgetGuard.reserve({
        scope: budgetScope,
        limitUsd: validatedRunCap,
        globalScope: globalBudgetScope,
        globalLimitUsd: validatedGlobalCap,
        taskLabel,
        model,
        attempt,
        worstCaseUsd,
      });
    } catch (reserveErr) {
      if (reserveErr instanceof BudgetError) {
        const runSum = budgetGuard.getSummary(budgetScope);
        const globalSum = globalBudgetScope
          ? budgetGuard.getSummary(globalBudgetScope, { byGlobalScope: true })
          : null;
        reserveErr.details = {
          ...(reserveErr.details || {}),
          reservedUsd: worstCaseUsd,
          contextPayloadBytes: payloadBytes,
          estimatedWorstCaseInputTokens,
          cumulativeRunCostUsd: runSum.effectiveUsd,
          remainingRunBudgetUsd: Number(Math.max(0, validatedRunCap - runSum.effectiveUsd).toFixed(6)),
          cumulativeGlobalCostUsd: globalSum ? globalSum.effectiveUsd : null,
          remainingGlobalBudgetUsd: globalSum
            ? Number(Math.max(0, validatedGlobalCap - globalSum.effectiveUsd).toFixed(6))
            : null,
        };
      }
      if (attempt > 1 && reserveErr instanceof BudgetError) {
        throw new BudgetError('Retry reservation rejected after failed response', {
          code:'RETRY_BUDGET_EXCEEDED',
          details:{...reserveErr.details,attempt,initialCode:reserveErr.code,previousError:lastError?.code??lastError?.name},
        });
      }
      throw reserveErr;
    }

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
        const parsed = await consumeAnthropicAgentStream(res, model, { idleTimeoutMs });
        if (parsed.truncated && parsed.usage.output_tokens !== maxTokens) {
          throw new StreamError('Output usage does not match the requested token limit',{
            retryable:true,usage:parsed.usage,actualModel:parsed.actualModel,code:'STREAM_MAX_TOKENS_MISMATCH',
          });
        }
        const pricingTable = budgetGuard.customPricing || REGISTERED_MODEL_PRICING;
        const pricingModel = pricingTable[parsed.actualModel] ? parsed.actualModel : model;
        const costUsd = estimateStrictCostUsd(pricingModel, parsed.usage, budgetGuard.customPricing || null);
        budgetGuard.settle(reservation.reservationId, {
          actualCostUsd: costUsd,
          usage: parsed.usage,
          reason: parsed.truncated ? 'max_tokens_discarded' : 'completed',
        });
        const runSum = budgetGuard.getSummary(budgetScope);
        const globalSum = globalBudgetScope
          ? budgetGuard.getSummary(globalBudgetScope, { byGlobalScope: true })
          : null;
        const actualTotalInputTokens =
          Number(parsed.usage?.input_tokens || 0) +
          Number(parsed.usage?.cache_creation_input_tokens || 0) +
          Number(parsed.usage?.cache_read_input_tokens || 0);
        return {
          ...parsed,
          reservedUsd: worstCaseUsd,
          costUsd,
          cumulativeRunCostUsd: runSum.effectiveUsd,
          remainingRunBudgetUsd: Number(Math.max(0, validatedRunCap - runSum.effectiveUsd).toFixed(6)),
          cumulativeGlobalCostUsd: globalSum ? globalSum.effectiveUsd : null,
          remainingGlobalBudgetUsd: globalSum
            ? Number(Math.max(0, validatedGlobalCap - globalSum.effectiveUsd).toFixed(6))
            : null,
          contextPayloadBytes: payloadBytes,
          estimatedWorstCaseInputTokens,
          actualTotalInputTokens,
          latencyMs: Date.now() - callStartMs,
          attempts: attempt,
          backend: 'api',
        };
      }

      const errText = await res.text();
      budgetGuard.settle(reservation.reservationId, {
        actualCostUsd: 0,
        reason: `http_${res.status}`,
      });
      lastError = new Error(`Anthropic API 오류 (${res.status}): ${errText.slice(0, 600)}`);
      if (!isRetryableStatus(res.status) || attempt === maxRetries) {
        throw lastError;
      }
      const delayMs = computeRetryDelayMs(attempt, res.headers);
      await sleepImpl(delayMs);
    } catch (err) {
      if (err instanceof BudgetError) {
        throw err;
      }
      let partialCost = null;
      if (err instanceof StreamError && err.usage && (err.usage.input_tokens > 0 || err.usage.output_tokens > 0)) {
        const pricingTable = budgetGuard.customPricing || REGISTERED_MODEL_PRICING;
        const billedModel = pricingTable[err.actualModel] ? err.actualModel : model;
        partialCost = estimateStrictCostUsd(billedModel, err.usage, budgetGuard.customPricing || null);
      }
      budgetGuard.holdUncertain(reservation.reservationId, {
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
      await sleepImpl(delayMs);
    } finally {
      clearTimeout(totalTimer);
    }
  }

  throw lastError ?? new Error('멀티턴 API 재시도 루프가 응답 없이 종료되었습니다.');
}
