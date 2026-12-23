/**
 * Naive Agent Stream Runner (Baseline).
 * Intentionally models common production mistakes:
 *  1. Treats stream end (or mid-stream read abort) as success without checking stop_reason/message_stop.
 *  2. Attempts "best-effort" auto-closing of truncated tool-call JSON and executes partial args.
 *  3. Keeps no durable disk ledger (or only checks tool_call_id in memory) — loses state on crash.
 *  4. Does not replay stored tool results or reconcile divergent retries.
 *  5. Does not deduplicate SSE chunks by event id.
 */

export async function consumeNaiveStream(res, { onToolBlockStop = null } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let text = '';
  const blocks = new Map();
  const eagerlyExecuted = new Set();

  const processRawEvent = (rawEvent) => {
    const dataLines = rawEvent
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim());
    if (!dataLines.length) return;
    let evt;
    try {
      evt = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }

    if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
      blocks.set(evt.index, {
        id: evt.content_block.id,
        name: evt.content_block.name,
        rawJson: '',
      });
    } else if (evt.type === 'content_block_delta') {
      if (evt.delta?.type === 'text_delta') {
        text += evt.delta.text || '';
      } else if (evt.delta?.type === 'input_json_delta') {
        const b = blocks.get(evt.index);
        if (b) b.rawJson += evt.delta.partial_json || '';
      }
    } else if (evt.type === 'content_block_stop' && onToolBlockStop) {
      // Realistic anti-pattern (Vercel AI SDK bug): eagerly execute tool before message_stop!
      const b = blocks.get(evt.index);
      if (b) {
        try {
          const parsedArgs = JSON.parse(b.rawJson);
          eagerlyExecuted.add(evt.index);
          onToolBlockStop({ id: b.id, name: b.name, args: parsedArgs });
        } catch {
          // ignore
        }
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        processRawEvent(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    }
  } catch {
    // Naive mistake: swallow mid-stream socket cut and treat accumulated buffer as finished
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const part of buffer.split(/\r?\n\r?\n/)) {
      if (part.trim()) processRawEvent(part);
    }
  }

  const toolCalls = [];
  let jsonParseErrors = 0;
  for (const [index, b] of blocks.entries()) {
    if (eagerlyExecuted.has(index)) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(b.rawJson);
    } catch {
      // Simulates lenient partial-JSON repair libraries (e.g., partial-json) that close truncated objects
      try {
        parsed = JSON.parse(`${b.rawJson}}`);
      } catch {
        jsonParseErrors++;
      }
    }
    if (parsed !== null) {
      toolCalls.push({ id: b.id, name: b.name, args: parsed });
    }
  }

  return { text, toolCalls, jsonParseErrors };
}

export async function runNaiveSingleTurn({
  serverUrl,
  scenario,
  attempt = 1,
  messages = [],
  faultSpec = null,
  toolSuite,
  eagerExecute = false,
}) {
  const res = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scenario, attempt, messages, faultSpec }),
  });

  const toolResults = [];
  const parsed = await consumeNaiveStream(res, {
    onToolBlockStop: eagerExecute
      ? (call) => {
          const tool = toolSuite.tools[call.name];
          if (!tool) return;
          const out = tool.execute(call.args);
          toolResults.push({ id: call.id, name: call.name, args: call.args, result: out, eager: true });
        }
      : null,
  });

  for (const call of parsed.toolCalls) {
    const tool = toolSuite.tools[call.name];
    if (!tool) continue;
    const out = tool.execute(call.args);
    toolResults.push({ id: call.id, name: call.name, args: call.args, result: out });
  }

  const savedFinalAnswer = parsed.toolCalls.length === 0 && toolResults.length === 0 ? parsed.text : null;

  return {
    status: 'TREATED_AS_SUCCESS',
    text: parsed.text,
    savedFinalAnswer,
    toolCalls: parsed.toolCalls,
    toolResults,
    jsonParseErrors: parsed.jsonParseErrors,
  };
}
