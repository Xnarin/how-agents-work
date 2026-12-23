export const ToolKind = Object.freeze({
  READ: 'READ',
  IDEMPOTENT_WRITE: 'IDEMPOTENT_WRITE',
  UNSAFE_WRITE: 'UNSAFE_WRITE',
});

export class SimulatedProcessCrashError extends Error {
  constructor(message = 'Simulated crash after tool side effect, before ledger DONE commit') {
    super(message);
    this.name = 'SimulatedProcessCrashError';
    this.code = 'SIMULATED_POST_EXEC_CRASH';
  }
}

/**
 * Deterministic pre-effect rejection (e.g., 400 validation / card declined) where
 * we KNOW no external side effect occurred, so the ledger should mark FAILED rather than stay PENDING.
 */
export class DeterministicToolError extends Error {
  constructor(message, { code = 'DETERMINISTIC_TOOL_ERROR' } = {}) {
    super(message);
    this.name = 'DeterministicToolError';
    this.code = code;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMockToolSuite({
  crashAfterExecOnce = false,
  crashOnToolName = null,
  deterministicDeclineOrderIds = [],
  asyncLatencyMs = 8,
} = {}) {
  const declinedSet = new Set(deterministicDeclineOrderIds);
  const serverIdempotencyStore = new Map();
  const executionLog = [];
  const activeReservations = new Set();
  const compensations = [];
  const sideEffectsByTool = new Map();
  let realSideEffects = 0;
  let readCalls = 0;
  let crashedOnce = false;

  const bumpSideEffect = (toolName) => {
    realSideEffects++;
    sideEffectsByTool.set(toolName, (sideEffectsByTool.get(toolName) || 0) + 1);
  };

  const maybeCrash = (toolName) => {
    if (!crashAfterExecOnce || crashedOnce) return;
    if (crashOnToolName && crashOnToolName !== toolName) return;
    crashedOnce = true;
    throw new SimulatedProcessCrashError(`Simulated crash after ${toolName} side effect, before ledger DONE commit`);
  };

  const tools = {
    get_order_status: {
      name: 'get_order_status',
      kind: ToolKind.READ,
      compensable: false,
      requiredArgs: ['orderId'],
      businessTarget: (args) => ({ orderId: args.orderId }),
      execute(args) {
        readCalls++;
        const result = { orderId: args.orderId, status: 'PAID' };
        executionLog.push({ tool: 'get_order_status', args, realEffect: false, result });
        return result;
      },
      async executeAsync(args) {
        await sleep(asyncLatencyMs);
        return this.execute(args);
      },
    },

    charge_card: {
      name: 'charge_card',
      kind: ToolKind.IDEMPOTENT_WRITE,
      compensable: true,
      requiredArgs: ['orderId', 'amount'],
      businessTarget: (args) => ({ orderId: args.orderId, amount: args.amount }),
      execute(args, { idempotencyKey } = {}) {
        if (declinedSet.has(args.orderId) || Number(args.amount) <= 0) {
          throw new DeterministicToolError(`Card declined before charge for order ${args.orderId}`, {
            code: 'CARD_DECLINED',
          });
        }
        if (idempotencyKey && serverIdempotencyStore.has(idempotencyKey)) {
          const cached = serverIdempotencyStore.get(idempotencyKey);
          executionLog.push({
            tool: 'charge_card',
            args,
            idempotencyKey,
            realEffect: false,
            serverDeduped: true,
            result: cached,
          });
          return cached;
        }
        bumpSideEffect('charge_card');
        const result = {
          chargeId: `ch_${realSideEffects}`,
          orderId: args.orderId,
          amount: args.amount,
          status: 'SUCCEEDED',
        };
        if (idempotencyKey) {
          serverIdempotencyStore.set(idempotencyKey, result);
        }
        executionLog.push({ tool: 'charge_card', args, idempotencyKey: idempotencyKey || null, realEffect: true, result });
        maybeCrash('charge_card');
        return result;
      },
      async executeAsync(args, opts = {}) {
        await sleep(asyncLatencyMs);
        return this.execute(args, opts);
      },
      compensate(args) {
        const comp = { refundedOrderId: args.orderId, amount: args.amount };
        compensations.push({ tool: 'charge_card', comp });
        return comp;
      },
    },

    create_ticket: {
      name: 'create_ticket',
      kind: ToolKind.IDEMPOTENT_WRITE,
      compensable: true,
      requiredArgs: ['incidentId', 'title'],
      businessTarget: (args) => ({ incidentId: args.incidentId }),
      execute(args, { idempotencyKey } = {}) {
        if (declinedSet.has(args.orderId) || Number(args.amount) <= 0) {
          throw new DeterministicToolError(`Card declined before charge for order ${args.orderId}`, {
            code: 'CARD_DECLINED',
          });
        }
        if (idempotencyKey && serverIdempotencyStore.has(idempotencyKey)) {
          const cached = serverIdempotencyStore.get(idempotencyKey);
          executionLog.push({
            tool: 'create_ticket',
            args,
            idempotencyKey,
            realEffect: false,
            serverDeduped: true,
            result: cached,
          });
          return cached;
        }
        bumpSideEffect('create_ticket');
        const result = {
          ticketId: `TKT-${100 + realSideEffects}`,
          incidentId: args.incidentId,
          title: args.title,
        };
        if (idempotencyKey) serverIdempotencyStore.set(idempotencyKey, result);
        executionLog.push({ tool: 'create_ticket', args, idempotencyKey: idempotencyKey || null, realEffect: true, result });
        maybeCrash('create_ticket');
        return result;
      },
      async executeAsync(args, opts = {}) {
        await sleep(asyncLatencyMs);
        return this.execute(args, opts);
      },
      compensate(args) {
        const comp = { closedIncidentId: args.incidentId };
        compensations.push({ tool: 'create_ticket', comp });
        return comp;
      },
    },

    reserve_seat: {
      name: 'reserve_seat',
      kind: ToolKind.IDEMPOTENT_WRITE,
      compensable: true,
      requiredArgs: ['tripId', 'seat'],
      businessTarget: (args) => ({ tripId: args.tripId, seat: args.seat }),
      execute(args, { idempotencyKey } = {}) {
        if (declinedSet.has(args.orderId) || Number(args.amount) <= 0) {
          throw new DeterministicToolError(`Card declined before charge for order ${args.orderId}`, {
            code: 'CARD_DECLINED',
          });
        }
        if (idempotencyKey && serverIdempotencyStore.has(idempotencyKey)) {
          const cached = serverIdempotencyStore.get(idempotencyKey);
          executionLog.push({
            tool: 'reserve_seat',
            args,
            idempotencyKey,
            realEffect: false,
            serverDeduped: true,
            result: cached,
          });
          return cached;
        }
        bumpSideEffect('reserve_seat');
        const key = `${args.tripId}:${args.seat}`;
        activeReservations.add(key);
        const result = { reservationId: `res_${realSideEffects}`, tripId: args.tripId, seat: args.seat };
        if (idempotencyKey) serverIdempotencyStore.set(idempotencyKey, result);
        executionLog.push({ tool: 'reserve_seat', args, idempotencyKey: idempotencyKey || null, realEffect: true, result });
        maybeCrash('reserve_seat');
        return result;
      },
      async executeAsync(args, opts = {}) {
        await sleep(asyncLatencyMs);
        return this.execute(args, opts);
      },
      compensate(args) {
        const key = `${args.tripId}:${args.seat}`;
        activeReservations.delete(key);
        const comp = { cancelledSeat: key };
        compensations.push({ tool: 'reserve_seat', comp });
        return comp;
      },
    },

    send_receipt_email: {
      name: 'send_receipt_email',
      kind: ToolKind.UNSAFE_WRITE,
      compensable: false,
      requiredArgs: ['orderId', 'to'],
      businessTarget: (args) => ({ orderId: args.orderId, to: args.to }),
      execute(args) {
        // External email provider has NO idempotency key support: every call sends a real email
        bumpSideEffect('send_receipt_email');
        const result = { emailId: `em_${realSideEffects}`, orderId: args.orderId, to: args.to, sent: true };
        executionLog.push({ tool: 'send_receipt_email', args, realEffect: true, result });
        maybeCrash('send_receipt_email');
        return result;
      },
      async executeAsync(args) {
        await sleep(asyncLatencyMs);
        return this.execute(args);
      },
    },
  };

  return {
    tools,
    validateArgs(toolName, args) {
      const tool = tools[toolName];
      if (!tool) return { ok: false, reason: `Unknown tool: ${toolName}` };
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, reason: 'Tool arguments must be a JSON object' };
      }
      for (const reqKey of tool.requiredArgs) {
        if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === '') {
          return { ok: false, reason: `Missing required argument: ${reqKey}` };
        }
      }
      return { ok: true };
    },
    getStats() {
      return {
        realSideEffects,
        sideEffectsByTool: Object.fromEntries(sideEffectsByTool.entries()),
        readCalls,
        activeReservations: [...activeReservations],
        compensations: [...compensations],
        executionLog: [...executionLog],
      };
    },
  };
}
