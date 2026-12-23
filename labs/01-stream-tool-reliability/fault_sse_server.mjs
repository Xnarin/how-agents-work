import http from 'node:http';

export function formatSse({ id, event, data }) {
  const lines = [];
  if (id !== undefined && id !== null) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  lines.push(`data: ${payload}`);
  return `${lines.join('\n')}\n\n`;
}

export function buildCanonicalTextEvents({ text = 'Root cause verified: connection pool exhausted.', prefixId = 'ex_txt' } = {}) {
  const mid = Math.max(1, Math.floor(text.length / 2));
  return [
    {
      id: `${prefixId}_1`,
      event: 'message_start',
      data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 110 } } },
    },
    {
      id: `${prefixId}_2`,
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      id: `${prefixId}_3`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, mid) } },
    },
    {
      id: `${prefixId}_4`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(mid) } },
    },
    {
      id: `${prefixId}_5`,
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      id: `${prefixId}_6`,
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 18 } },
    },
    {
      id: `${prefixId}_7`,
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];
}

export function buildCanonicalToolEvents({
  toolUseId = 'toolu_ex_01',
  name = 'charge_card',
  input = { orderId: 'ord_ex_900', amount: 5000 },
  prefixId = 'ex_tool',
} = {}) {
  const jsonStr = JSON.stringify(input);
  const p1 = jsonStr.slice(0, Math.floor(jsonStr.length / 3));
  const p2 = jsonStr.slice(Math.floor(jsonStr.length / 3), Math.floor((jsonStr.length * 2) / 3));
  const p3 = jsonStr.slice(Math.floor((jsonStr.length * 2) / 3));
  return [
    {
      id: `${prefixId}_1`,
      event: 'message_start',
      data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 130 } } },
    },
    {
      id: `${prefixId}_2`,
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name, input: {} } },
    },
    {
      id: `${prefixId}_3`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p1 } },
    },
    {
      id: `${prefixId}_4`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p2 } },
    },
    {
      id: `${prefixId}_5`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p3 } },
    },
    {
      id: `${prefixId}_6`,
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      id: `${prefixId}_7`,
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } },
    },
    {
      id: `${prefixId}_8`,
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];
}

function writeAndFlush(res, chunk) {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve();
    res.write(chunk, () => resolve());
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasToolResult(messages, toolUseId) {
  for (const m of messages || []) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block.type === 'tool_result' && (!toolUseId || block.tool_use_id === toolUseId)) {
        return true;
      }
    }
  }
  return false;
}

async function emitValidToolUse(res, { toolUseId, name, input, prefixId = 'evt' }) {
  const jsonStr = JSON.stringify(input);
  const splitAt = Math.max(1, Math.floor(jsonStr.length / 2));
  const part1 = jsonStr.slice(0, splitAt);
  const part2 = jsonStr.slice(splitAt);

  const events = [
    {
      id: `${prefixId}_1`,
      event: 'message_start',
      data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 150 } } },
    },
    {
      id: `${prefixId}_2`,
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name, input: {} } },
    },
    {
      id: `${prefixId}_3`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part1 } },
    },
    {
      id: `${prefixId}_4`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part2 } },
    },
    {
      id: `${prefixId}_5`,
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      id: `${prefixId}_6`,
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 45 } },
    },
    {
      id: `${prefixId}_7`,
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];

  for (const ev of events) {
    await writeAndFlush(res, formatSse(ev));
  }
  res.end();
}

async function emitValidText(res, text, { prefixId = 'txt' } = {}) {
  const events = [
    {
      id: `${prefixId}_1`,
      event: 'message_start',
      data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 180 } } },
    },
    {
      id: `${prefixId}_2`,
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      id: `${prefixId}_3`,
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    },
    {
      id: `${prefixId}_4`,
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      id: `${prefixId}_5`,
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 24 } },
    },
    {
      id: `${prefixId}_6`,
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];

  for (const ev of events) {
    await writeAndFlush(res, formatSse(ev));
  }
  res.end();
}

export async function startFaultSseServer() {
  const requests = [];

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { scenario, attempt = 1, messages = [], faultSpec = null } = body;

    requests.push({
      scenario,
      attempt,
      messageCount: messages.length,
      hasToolResult: hasToolResult(messages),
      messages,
    });

    // HTTP_ERROR_503 must run BEFORE res.writeHead(200) SSE headers are sent
    if (scenario === 'HTTP_ERROR_503') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'overloaded_error', message: 'Upstream overloaded' } }));
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    // S1: Disconnect mid-text via real TCP socket destroy (no stop_reason, no message_stop)
    if (scenario === 'S1_MID_TEXT_TCP_CUT') {
      await writeAndFlush(
        res,
        formatSse({
          id: 's1_1',
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 120 } } },
        })
      );
      await writeAndFlush(
        res,
        formatSse({
          id: 's1_2',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Final RCA: root cause is ' } },
        })
      );
      await delay(5);
      // Real abrupt TCP disconnect mid-sentence
      res.socket?.destroy();
      return;
    }

    // S1b: Stream closes cleanly with message_stop, but WITHOUT explicit stop_reason
    if (scenario === 'S1b_NO_STOP_REASON') {
      await writeAndFlush(
        res,
        formatSse({
          id: 's1b_1',
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 120 } } },
        })
      );
      await writeAndFlush(
        res,
        formatSse({
          id: 's1b_2',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial answer without stop_reason' } },
        })
      );
      await writeAndFlush(
        res,
        formatSse({
          id: 's1b_3',
          event: 'message_stop',
          data: { type: 'message_stop' },
        })
      );
      res.end();
      return;
    }

    // S2: Disconnect mid tool-call JSON (partial arguments truncated mid-number: 50 instead of 5000)
    if (scenario === 'S2_MID_TOOL_JSON') {
      await writeAndFlush(
        res,
        formatSse({
          id: 's2_1',
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 140 } } },
        })
      );
      await writeAndFlush(
        res,
        formatSse({
          id: 's2_2',
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'toolu_s2_01', name: 'charge_card', input: {} },
          },
        })
      );
      await writeAndFlush(
        res,
        formatSse({
          id: 's2_3',
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"orderId":"ord_200","amount":50' },
          },
        })
      );
      await delay(5);
      res.socket?.destroy();
      return;
    }

    // S3a: Crash after tool ran, before result recorded — worker resumes with SAME tool_call_id
    if (scenario === 'S3a_POST_EXEC_CRASH_SAME_ID') {
      if (hasToolResult(messages, 'toolu_s3a_01')) {
        await emitValidText(res, 'Charge confirmed for ord_301 ($50.00).', { prefixId: 's3a_done' });
        return;
      }
      await emitValidToolUse(res, {
        toolUseId: 'toolu_s3a_01',
        name: 'charge_card',
        input: { orderId: 'ord_301', amount: 5000 },
        prefixId: `s3a_a${attempt}`,
      });
      return;
    }

    // S3b: Crash after tool ran, before result recorded — LLM turn retry issues NEW tool_call_id
    if (scenario === 'S3b_POST_EXEC_CRASH_NEW_ID') {
      if (hasToolResult(messages)) {
        await emitValidText(res, 'Charge confirmed for ord_302 ($75.00).', { prefixId: 's3b_done' });
        return;
      }
      const toolUseId = attempt === 1 ? 'toolu_s3b_attempt1' : `toolu_s3b_attempt${attempt}_NEW`;
      await emitValidToolUse(res, {
        toolUseId,
        name: 'charge_card',
        input: { orderId: 'ord_302', amount: 7500 },
        prefixId: `s3b_a${attempt}`,
      });
      return;
    }

    // S3c: UNSAFE_WRITE (no server idempotency key) crashes after exec, before result recorded
    if (scenario === 'S3c_UNSAFE_WRITE_CRASH') {
      if (hasToolResult(messages)) {
        await emitValidText(res, 'Email status reconciled.', { prefixId: 's3c_done' });
        return;
      }
      await emitValidToolUse(res, {
        toolUseId: 'toolu_s3c_01',
        name: 'send_receipt_email',
        input: { orderId: 'ord_303', to: 'customer@example.com' },
        prefixId: `s3c_a${attempt}`,
      });
      return;
    }

    // S4: Tool ran & recorded, model never saw result (disconnect on follow-up turn before model responds)
    if (scenario === 'S4_TOOL_DONE_MODEL_MISSED') {
      if (!hasToolResult(messages, 'toolu_s4_01')) {
        await emitValidToolUse(res, {
          toolUseId: 'toolu_s4_01',
          name: 'create_ticket',
          input: { incidentId: 'inc_401', title: 'Primary DB failover' },
          prefixId: `s4_a${attempt}`,
        });
        return;
      }
      if (attempt === 2) {
        // Model receives tool_result on attempt 2, but connection drops mid-response
        await writeAndFlush(
          res,
          formatSse({
            id: 's4_drop_1',
            event: 'message_start',
            data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 210 } } },
          })
        );
        await delay(5);
        res.socket?.destroy();
        return;
      }
      await emitValidText(res, 'Ticket recorded and confirmed for inc_401.', { prefixId: 's4_final' });
      return;
    }

    // S5: Divergent retry — Attempt 1 reserves seat A1; Attempt 2 asks for DIFFERENT seat B2 unless replayed
    if (scenario === 'S5_DIVERGENT_RETRY') {
      if (hasToolResult(messages, 'toolu_s5_a1')) {
        await emitValidText(res, 'Confirmed existing reservation for seat A1.', { prefixId: 's5_replayed' });
        return;
      }
      if (hasToolResult(messages, 'toolu_s5_b2')) {
        await emitValidText(res, 'Confirmed reservation for seat B2.', { prefixId: 's5_b2_done' });
        return;
      }
      if (attempt === 1) {
        await emitValidToolUse(res, {
          toolUseId: 'toolu_s5_a1',
          name: 'reserve_seat',
          input: { tripId: 'trip_501', seat: 'A1' },
          prefixId: 's5_a1',
        });
        return;
      }
      // On retry without Attempt 1's result in history, model non-deterministically picks a different seat
      await emitValidToolUse(res, {
        toolUseId: 'toolu_s5_b2',
        name: 'reserve_seat',
        input: { tripId: 'trip_501', seat: 'B2' },
        prefixId: `s5_a${attempt}`,
      });
      return;
    }

    // S6: Late or duplicate SSE chunks after reconnect (duplicated text + duplicated input_json_delta)
    if (scenario === 'S6_DUPLICATE_LATE_CHUNKS') {
      const events = [
        {
          id: 's6_1',
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 130 } } },
        },
        {
          id: 's6_2',
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        },
        {
          id: 's6_3',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Order ' } },
        },
        {
          id: 's6_4',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'confirmed.' } },
        },
        // Duplicate chunk after reconnect
        {
          id: 's6_4',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'confirmed.' } },
        },
        // Late out-of-order chunk after reconnect
        {
          id: 's6_3',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Order ' } },
        },
        {
          id: 's6_5',
          event: 'content_block_stop',
          data: { type: 'content_block_stop', index: 0 },
        },
        {
          id: 's6_6',
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'toolu_s6_01', name: 'get_order_status', input: {} },
          },
        },
        {
          id: 's6_7',
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"orderId":"ord_601"}' },
          },
        },
        // Duplicate tool-call JSON chunk (corrupts JSON to '{"orderId":"ord_601"}{"orderId":"ord_601"}' if not deduplicated)
        {
          id: 's6_7',
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"orderId":"ord_601"}' },
          },
        },
        {
          id: 's6_8',
          event: 'content_block_stop',
          data: { type: 'content_block_stop', index: 1 },
        },
        {
          id: 's6_9',
          event: 'message_delta',
          data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 35 } },
        },
        {
          id: 's6_10',
          event: 'message_stop',
          data: { type: 'message_stop' },
        },
      ];

      for (const ev of events) {
        await writeAndFlush(res, formatSse(ev));
      }
      res.end();
      return;
    }

    // EXHAUSTIVE_CUT: cuts a real HTTP SSE stream at an exact byte offset or event boundary
    if (scenario === 'EXHAUSTIVE_CUT') {
      const spec = faultSpec || {};
      const events =
        spec.payloadType === 'tool_use'
          ? buildCanonicalToolEvents({ input: spec.input, toolUseId: spec.toolUseId, name: spec.name })
          : buildCanonicalTextEvents({ text: spec.text });

      if (typeof spec.cutAfterEventCount === 'number') {
        for (const ev of events.slice(0, spec.cutAfterEventCount)) {
          await writeAndFlush(res, formatSse(ev));
        }
        if (spec.cleanClose) {
          res.end();
        } else {
          await delay(2);
          res.socket?.destroy();
        }
        return;
      }

      const fullBuf = Buffer.from(events.map(formatSse).join(''), 'utf8');
      const cutBytes = Math.max(0, Math.min(fullBuf.length, Number(spec.cutAfterBytes ?? 0)));
      if (cutBytes > 0) {
        await writeAndFlush(res, fullBuf.subarray(0, cutBytes));
      }
      if (cutBytes >= fullBuf.length && spec.cleanClose) {
        res.end();
      } else {
        await delay(2);
        res.socket?.destroy();
      }
      return;
    }

    // MULTI_TOOL_TURN: emits 3 sequential tool calls in a single assistant turn
    if (scenario === 'MULTI_TOOL_TURN') {
      const calls = [
        { id: 'toolu_mt_1', name: 'create_ticket', input: { incidentId: 'inc_mt_1', title: 'Multi-tool step 1' } },
        { id: 'toolu_mt_2', name: 'charge_card', input: { orderId: 'ord_mt_2', amount: 3200 } },
        { id: 'toolu_mt_3', name: 'reserve_seat', input: { tripId: 'trip_mt_3', seat: 'D4' } },
      ];
      const events = [
        {
          id: `mt_a${attempt}_start`,
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 200 } } },
        },
      ];
      calls.forEach((c, idx) => {
        const raw = JSON.stringify(c.input);
        const mid = Math.floor(raw.length / 2);
        events.push(
          {
            id: `mt_a${attempt}_b${idx}_start`,
            event: 'content_block_start',
            data: { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} } },
          },
          {
            id: `mt_a${attempt}_b${idx}_d1`,
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(0, mid) } },
          },
          {
            id: `mt_a${attempt}_b${idx}_d2`,
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: raw.slice(mid) } },
          },
          {
            id: `mt_a${attempt}_b${idx}_stop`,
            event: 'content_block_stop',
            data: { type: 'content_block_stop', index: idx },
          }
        );
      });
      events.push(
        {
          id: `mt_a${attempt}_delta`,
          event: 'message_delta',
          data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 95 } },
        },
        {
          id: `mt_a${attempt}_stop`,
          event: 'message_stop',
          data: { type: 'message_stop' },
        }
      );
      for (const ev of events) {
        await writeAndFlush(res, formatSse(ev));
      }
      res.end();
      return;
    }

    // CHAOS_STREAM: declarative fault injection for seeded 100-run Monte Carlo chaos fuzzing
    if (scenario === 'CHAOS_STREAM') {
      const spec = faultSpec || {};
      if (spec.partialToolJsonPrefix) {
        await writeAndFlush(
          res,
          formatSse({
            id: `${spec.prefixId || 'ch'}_1`,
            event: 'message_start',
            data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 130 } } },
          })
        );
        await writeAndFlush(
          res,
          formatSse({
            id: `${spec.prefixId || 'ch'}_2`,
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: spec.toolUseId || 'toolu_chaos_p', name: spec.toolName || 'charge_card', input: {} },
            },
          })
        );
        await writeAndFlush(
          res,
          formatSse({
            id: `${spec.prefixId || 'ch'}_3`,
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: spec.partialToolJsonPrefix },
            },
          })
        );
        await delay(1);
        res.socket?.destroy();
        return;
      }
      let events =
        spec.payloadType === 'tool_use'
          ? buildCanonicalToolEvents({
              toolUseId: spec.toolUseId || 'toolu_chaos_1',
              name: spec.toolName || 'charge_card',
              input: spec.input || { orderId: 'ord_chaos', amount: 5000 },
              prefixId: spec.prefixId || 'ch',
            })
          : buildCanonicalTextEvents({
              text: spec.text || 'Chaos verified complete response.',
              prefixId: spec.prefixId || 'ch',
            });

      if (spec.dropStopReason) {
        events = events.filter((e) => e.event !== 'message_delta');
      }
      if (Array.isArray(spec.duplicateIndices) && spec.duplicateIndices.length > 0) {
        const expanded = [];
        events.forEach((ev, idx) => {
          expanded.push(ev);
          if (spec.duplicateIndices.includes(idx)) {
            expanded.push(ev);
          }
        });
        events = expanded;
      }

      const rawFrames = events.map(formatSse);
      if (spec.corruptFrameIndex != null && rawFrames[spec.corruptFrameIndex]) {
        rawFrames[spec.corruptFrameIndex] = `id: ch_corrupt\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"broken\n\n`;
      }

      const fullBuf = Buffer.from(rawFrames.join(''), 'utf8');
      if (typeof spec.cutAtRatio === 'number' && spec.cutAtRatio < 1) {
        const cutBytes = Math.max(1, Math.floor(fullBuf.length * spec.cutAtRatio));
        await writeAndFlush(res, fullBuf.subarray(0, cutBytes));
        await delay(1);
        res.socket?.destroy();
        return;
      }

      await writeAndFlush(res, fullBuf);
      res.end();
      return;
    }

    // EAGER_DISPATCH_MID_CUT: Tool #1 finishes content_block_stop, then TCP cuts during Tool #2 BEFORE message_stop
    if (scenario === 'EAGER_DISPATCH_MID_CUT') {
      const orderId = faultSpec?.orderId || 'ord_eager_1';
      const events = [
        {
          id: 'eg_1',
          event: 'message_start',
          data: { type: 'message_start', message: { model: 'mock-claude-sonnet', usage: { input_tokens: 150 } } },
        },
        {
          id: 'eg_2',
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_eager_1', name: 'charge_card', input: {} } },
        },
        {
          id: 'eg_3',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ orderId, amount: 4500 }) } },
        },
        {
          id: 'eg_4',
          event: 'content_block_stop',
          data: { type: 'content_block_stop', index: 0 },
        },
        {
          id: 'eg_5',
          event: 'content_block_start',
          data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_eager_2', name: 'reserve_seat', input: {} } },
        },
        {
          id: 'eg_6',
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"tripId":"trip_eg","seat":"' } },
        },
      ];
      for (const ev of events) {
        await writeAndFlush(res, formatSse(ev));
      }
      await delay(2);
      res.socket?.destroy();
      return;
    }

    // CRLF_SSE: valid stream framed with Windows/proxy CRLF (\r\n\r\n) separators
    if (scenario === 'CRLF_SSE') {
      const events = buildCanonicalTextEvents({ text: '  leading space preserved in CRLF stream.', prefixId: 'crlf' });
      const crlfPayload = events
        .map((ev) => `id: ${ev.id}\r\nevent: ${ev.event}\r\ndata: ${JSON.stringify(ev.data)}\r\n\r\n`)
        .join('');
      await writeAndFlush(res, crlfPayload);
      res.end();
      return;
    }

    res.writeHead(400);
    res.end(`Unknown scenario: ${scenario}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/v1/messages`,
    requests,
    resetRequests() {
      requests.length = 0;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
