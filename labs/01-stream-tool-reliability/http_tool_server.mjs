import http from 'node:http';
import { canonicalizeJson } from './ledger.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Independent central HTTP mock tool server for multi-process reliability experiments.
 * Tracks ground-truth external side effects centrally (never summed from worker memory).
 *
 * Exposes two deliberately distinct external tools:
 *  - `charge_card`: supports server-side `x-idempotency-key` deduplication (IDEMPOTENT_WRITE)
 *  - `send_receipt_email`: does NOT support server-side idempotency keys (UNSAFE_WRITE) —
 *    every HTTP POST creates a real side effect even if an idempotency key header is sent.
 */
export async function startCentralToolServer({ latencyMs = 20 } = {}) {
  let externalCallAttempts = 0;
  let realSideEffects = 0;
  let serverDedupedHits = 0;
  const serverIdempotencyStore = new Map();
  const sideEffectsByLogicalKey = new Map();
  const callHistory = [];

  const recordRealEffect = (toolName, args) => {
    realSideEffects++;
    const logicalKey = `${toolName}:${canonicalizeJson(args)}`;
    const prev = sideEffectsByLogicalKey.get(logicalKey) || 0;
    sideEffectsByLogicalKey.set(logicalKey, prev + 1);
    return prev + 1;
  };

  const getMetrics = () => {
    let duplicateSideEffects = 0;
    for (const count of sideEffectsByLogicalKey.values()) {
      if (count > 1) duplicateSideEffects += count - 1;
    }
    return {
      externalCallAttempts,
      realSideEffects,
      duplicateSideEffects,
      serverDedupedHits,
      sideEffectsByLogicalKey: Object.fromEntries(sideEffectsByLogicalKey.entries()),
      callHistoryCount: callHistory.length,
    };
  };

  const reset = () => {
    externalCallAttempts = 0;
    realSideEffects = 0;
    serverDedupedHits = 0;
    serverIdempotencyStore.clear();
    sideEffectsByLogicalKey.clear();
    callHistory.length = 0;
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(getMetrics()));
      return;
    }
    if (req.method === 'POST' && req.url === '/reset') {
      reset();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.startsWith('/tools/')) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const toolName = req.url.slice('/tools/'.length);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const args = body.args || {};
    const workerPid = body.workerPid || null;
    const idemKey = req.headers['x-idempotency-key'] ? String(req.headers['x-idempotency-key']) : null;

    externalCallAttempts++;
    if (latencyMs > 0) await delay(latencyMs);

    if (toolName === 'charge_card') {
      if (idemKey && serverIdempotencyStore.has(idemKey)) {
        serverDedupedHits++;
        const cached = serverIdempotencyStore.get(idemKey);
        callHistory.push({ toolName, args, idemKey, workerPid, realEffect: false, serverDeduped: true });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, serverDeduped: true, result: cached }));
        return;
      }
      const effectSeq = recordRealEffect(toolName, args);
      const result = {
        chargeId: `ch_mp_${realSideEffects}`,
        orderId: args.orderId,
        amount: args.amount,
        effectSeq,
        status: 'SUCCEEDED',
      };
      if (idemKey) serverIdempotencyStore.set(idemKey, result);
      callHistory.push({ toolName, args, idemKey, workerPid, realEffect: true, result });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverDeduped: false, result }));
      return;
    }

    if (toolName === 'send_receipt_email') {
      // Deliberately ignores `x-idempotency-key` to model external non-idempotent APIs (UNSAFE_WRITE)
      const effectSeq = recordRealEffect(toolName, args);
      const result = {
        emailId: `em_mp_${realSideEffects}`,
        orderId: args.orderId,
        to: args.to,
        effectSeq,
        sent: true,
      };
      callHistory.push({ toolName, args, idemKey, workerPid, realEffect: true, result });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverDeduped: false, result }));
      return;
    }

    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getMetrics,
    reset,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
