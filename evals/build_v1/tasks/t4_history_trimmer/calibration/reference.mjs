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

function groupAtomicTurns(messages) {
  const groups = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));
      const group = [msg];
      let j = i + 1;
      while (j < messages.length && messages[j].role === 'tool' && expectedIds.has(messages[j].toolCallId)) {
        group.push(messages[j]);
        j++;
      }
      groups.push(group);
      i = j;
    } else if (msg.role === 'tool') {
      // Standalone orphan in input: skip rather than emitting invalid orphan
      i++;
    } else {
      groups.push([msg]);
      i++;
    }
  }
  return groups;
}

export function trimHistory(messages, { maxTokens, preserveSystem = true } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const limit = Number(maxTokens);
  if (!Number.isFinite(limit) || limit <= 0) return [];

  const cloned = structuredClone(messages);
  let startIdx = 0;
  const leadingSystem = [];
  if (preserveSystem) {
    while (startIdx < cloned.length && cloned[startIdx].role === 'system') {
      leadingSystem.push(cloned[startIdx]);
      startIdx++;
    }
  }

  const sysTokens = estimateHistoryTokens(leadingSystem);
  const remainingBudget = limit - sysTokens;
  if (remainingBudget <= 0) {
    return leadingSystem;
  }

  const rest = cloned.slice(startIdx).filter((m) => (preserveSystem ? m.role !== 'system' : true));
  const groups = groupAtomicTurns(rest);

  const keptGroups = [];
  let used = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const gTokens = estimateHistoryTokens(groups[i]);
    if (used + gTokens <= remainingBudget) {
      keptGroups.push(groups[i]);
      used += gTokens;
    } else {
      // Keep contiguous recent suffix; stop once oldest-boundary group doesn't fit
      break;
    }
  }

  keptGroups.reverse();
  return [...leadingSystem, ...keptGroups.flat()];
}
