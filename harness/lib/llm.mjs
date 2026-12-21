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

async function consumeAnthropicStream(res, fallbackModel) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let text = '';
  let actualModel = fallbackModel;
  let stopReason = null;
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLines = rawEvent
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const payloadStr = dataLines.join('\n');
      if (payloadStr === '[DONE]') continue;

      let evt;
      try {
        evt = JSON.parse(payloadStr);
      } catch {
        continue;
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
      } else if (evt.type === 'error') {
        throw new Error(`Anthropic stream error: ${JSON.stringify(evt.error || evt)}`);
      }
    }
  }

  return { text, usage, stopReason, actualModel };
}

async function callAnthropicApi({ systemPrompt, userPrompt, model, maxTokens, taskLabel, budgetLimitUsd }) {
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
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    if (res.ok) {
      const { text, usage, stopReason, actualModel } = await consumeAnthropicStream(res, model);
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
    const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
    if (!retryable || attempt === maxRetries) {
      throw new Error(`Anthropic API 오류 (${res.status}): ${errText.slice(0, 600)}`);
    }
    const retryAfterSec = Number(res.headers.get('retry-after') || 0);
    const delayMs = retryAfterSec > 0 ? retryAfterSec * 1000 : Math.min(60_000, 2000 * 2 ** (attempt - 1));
    console.warn(`[retry ${attempt}/${maxRetries}] ${taskLabel} (${res.status}) — ${(delayMs / 1000).toFixed(1)}초 후 재시도`);
    await sleep(delayMs);
  }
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

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => reject(new Error(`claude CLI 실행 실패: ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`claude CLI 종료 코드 ${code}: ${stderr.slice(0, 500)}`));
      }
      recordCost({
        backend: 'claude-cli',
        taskLabel,
        model: model || 'default',
        inputTokens: Math.round(combinedPrompt.length / 4),
        outputTokens: Math.round(stdout.length / 4),
        costUsd: 0,
      });
      resolve({ text: stdout.trim(), usage: {}, costUsd: 0, stopReason: 'end_turn' });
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
  const fenced = rawText.match(/```json\s*([\s\S]*?)```/i) || rawText.match(/```\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1].trim() : rawText.trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('응답에서 JSON 객체를 찾을 수 없습니다.');
  }
  const slice = candidate.slice(firstBrace, lastBrace + 1);
  return JSON.parse(slice);
}
