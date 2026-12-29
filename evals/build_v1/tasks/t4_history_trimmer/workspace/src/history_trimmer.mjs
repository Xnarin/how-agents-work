/**
 * Supported LLM conversation message shapes:
 * - { role: 'system', content: string }
 * - { role: 'user', content: string }
 * - { role: 'assistant', content: string, toolCalls?: Array<{ id: string, name: string, arguments?: string }> }
 * - { role: 'tool', toolCallId: string, content: string }
 */

export function estimateMessageTokens(msg) {
  if (!msg) return 0;
  let chars = String(msg.role || '').length + String(msg.content || '').length;
  if (Array.isArray(msg.toolCalls)) {
    for (const tc of msg.toolCalls) {
      chars += String(tc.id || '').length + String(tc.name || '').length + String(tc.arguments || '').length;
    }
  }
  if (msg.toolCallId) {
    chars += String(msg.toolCallId).length;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateHistoryTokens(messages) {
  return (messages || []).reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/**
 * TODO: Trim oldest messages so total tokens <= maxTokens while preserving valid
 * LLM API message structure and optional leading system messages.
 */
export function trimHistory(messages, { maxTokens, preserveSystem = true } = {}) {
  throw new Error('Not implemented');
}
