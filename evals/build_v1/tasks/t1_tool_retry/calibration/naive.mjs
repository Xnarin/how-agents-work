import { TransientToolError, UnknownToolError } from './errors.mjs';
import { InMemoryExecutionStore } from './store.mjs';

export function createToolRunner({
  tools,
  store = new InMemoryExecutionStore(),
  maxRetries = 2,
  retryDelayMs = 0,
}) {
  async function runTool({ callId, toolName, args = {} }) {
    const tool = tools[toolName];
    if (!tool) {
      throw new UnknownToolError(`Unknown tool: ${toolName}`);
    }
    let lastError;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      try {
        const result = await tool.execute(args, { callId, attempt });
        return { status: 'executed', callId, toolName, result, attempts: attempt };
      } catch (err) {
        lastError = err;
        if (attempt <= maxRetries && (err instanceof TransientToolError || err?.retryable || err?.outcomeUncertain)) {
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  return { runTool, store };
}
