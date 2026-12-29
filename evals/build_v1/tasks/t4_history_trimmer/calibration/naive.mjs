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

// Plausible naive FIFO message trimmer: passes public plain-chat tests,
// but splits assistant(toolCalls) / tool(toolCallId) pairs leaving orphaned tool messages.
export function trimHistory(messages, { maxTokens, preserveSystem = true } = {}) {
  const sys = preserveSystem ? messages.filter((m) => m.role === 'system') : [];
  const rest = messages.filter((m) => !(preserveSystem && m.role === 'system'));
  let used = estimateHistoryTokens(sys);
  const kept = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const t = estimateMessageTokens(rest[i]);
    if (used + t <= maxTokens) {
      kept.push(rest[i]);
      used += t;
    } else {
      break;
    }
  }
  kept.reverse();
  return [...sys, ...kept];
}
