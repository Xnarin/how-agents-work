import { UnknownToolError } from './errors.mjs';
import { InMemoryExecutionStore } from './store.mjs';

/**
 * Tool descriptor shape:
 *   {
 *     kind: 'read' | 'idempotent_write' | 'non_idempotent_write',
 *     execute: async (args, { callId, attempt }) => any
 *   }
 */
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
    const result = await tool.execute(args, { callId, attempt: 1 });
    return {
      status: 'executed',
      callId,
      toolName,
      result,
      attempts: 1,
    };
  }

  return { runTool, store };
}
