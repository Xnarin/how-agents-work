export const BUILD_V1_BASE_SYSTEM = `You are a careful software engineer implementing a requested feature in an existing Node.js (ESM) module.

OUTPUT RULES (STRICT):
- Return ONLY a single valid JSON object (no surrounding prose outside JSON).
- Exact JSON schema:
  {
    "files": {
      "<relative/path/to/file.mjs>": "<complete updated file contents>"
    },
    "summary": "<concise summary of changes, <= 80 words>",
    "unverified_risks": ["<remaining risks or assumptions not directly verifiable, <= 3 items>"]
  }
- Only modify target file(s) listed in the task prompt.
- Return COMPLETE file contents for every modified file (never diffs, placeholders, or "// ... rest unchanged").
- Do NOT introduce external npm dependencies; use only Node.js built-ins and files already in the workspace.
- Preserve all existing exported function/class signatures and public test expectations.`;

export function buildV1SystemPrompt({ arm, skillS, skillG }) {
  if (arm === 'A') {
    return [{ type: 'text', text: BUILD_V1_BASE_SYSTEM }];
  }
  const addon = arm === 'S' ? skillS : arm === 'G' ? skillG : null;
  if (!addon) {
    throw new Error(`Invalid build_v1 arm: ${arm}`);
  }
  return [
    { type: 'text', text: BUILD_V1_BASE_SYSTEM },
    {
      type: 'text',
      text: addon,
      cache_control: { type: 'ephemeral' },
    },
  ];
}

export function buildV1TaskUserPrompt({ taskTitle, requestMarkdown, targetFiles, workspaceFiles }) {
  const sections = [
    `# Implementation Request: ${taskTitle}`,
    '',
    requestMarkdown.trim(),
    '',
    `## Target File(s) Allowed to Edit`,
    ...targetFiles.map((f) => `- \`${f}\``),
    '',
    `## Current Workspace Files`,
  ];

  for (const [relPath, content] of Object.entries(workspaceFiles)) {
    sections.push('', `### File: \`${relPath}\``, '```javascript', content.trimEnd(), '```');
  }

  sections.push(
    '',
    'Return ONLY the single valid JSON object matching the required schema with complete updated file contents.'
  );
  return sections.join('\n');
}

export function buildV1RepairUserPrompt({ publicTestOutput }) {
  const clipped = String(publicTestOutput || '').slice(0, 6000);
  return [
    'Your previous implementation failed the PUBLIC test suite:',
    '',
    '```text',
    clipped,
    '```',
    '',
    'Fix the issue and return ONLY the single valid JSON object with complete updated file contents for the allowed target file(s).',
  ].join('\n');
}

export function validateBuildV1Response(parsed, allowedTargetFiles) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'ROOT_NOT_OBJECT' };
  }
  if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return { valid: false, error: 'MISSING_FILES_OBJECT' };
  }
  const allowed = new Set(allowedTargetFiles);
  const keys = Object.keys(parsed.files);
  if (keys.length === 0) {
    return { valid: false, error: 'EMPTY_FILES_OBJECT' };
  }
  for (const k of keys) {
    if (!allowed.has(k)) {
      return { valid: false, error: `DISALLOWED_TARGET_FILE:${k}` };
    }
    if (typeof parsed.files[k] !== 'string' || parsed.files[k].trim().length < 20) {
      return { valid: false, error: `INVALID_FILE_CONTENT:${k}` };
    }
  }
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
    return { valid: false, error: 'MISSING_SUMMARY' };
  }
  const risks = Array.isArray(parsed.unverified_risks)
    ? parsed.unverified_risks.map((x) => String(x))
    : [];
  return {
    valid: true,
    error: null,
    files: parsed.files,
    summary: parsed.summary.trim(),
    unverified_risks: risks,
  };
}
