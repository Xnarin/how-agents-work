import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

export const MULTITURN_POC_CONSTANTS = Object.freeze({
  MODEL: 'claude-sonnet-4-6',
  TEMPERATURE: 0,
  MAX_TURNS: 12,
  MAX_TEST_RUNS: 6,
  MAX_TOKENS_PER_TURN: 2560,
  PER_RUN_CAP_USD: 0.4,
  GLOBAL_CAP_USD: 6.0,
  TEST_TIMEOUT_MS: 30_000,
  MAX_READ_LINES: 300,
  MAX_SEARCH_MATCHES: 50,
  MAX_TEST_OUTPUT_BYTES: 8192,
  MAX_WRITE_BYTES: 65_536,
  PRIMARY_TASKS: Object.freeze(['M1', 'M2', 'M3', 'M4']),
  REPEATABILITY_TASK: 'M1',
  ARMS: Object.freeze(['A', 'G', 'S']),
});

export const AGENT_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'list_files',
    description:
      'List files and directories inside the repository workspace relative to the workspace root. Hidden git metadata is unavailable.',
    input_schema: {
      type: 'object',
      properties: {
        dir: {
          type: 'string',
          description: 'Relative directory path inside workspace (default ".").',
        },
        max_depth: {
          type: 'integer',
          description: 'Maximum recursion depth (1 to 4, default 3).',
          minimum: 1,
          maximum: 4,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description:
      'Read a line range from a UTF-8 text file inside the workspace (at most 300 lines per call).',
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path inside workspace.',
        },
        start_line: {
          type: 'integer',
          description: '1-based start line (inclusive, default 1).',
          minimum: 1,
        },
        end_line: {
          type: 'integer',
          description: '1-based end line (inclusive, max 300 lines from start_line).',
          minimum: 1,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_code',
    description:
      'Search UTF-8 text files inside the workspace for a literal substring or regular expression (returns up to 50 matching lines).',
    input_schema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Search pattern (literal by default; set regex=true for regular expression).',
        },
        regex: {
          type: 'boolean',
          description: 'Treat pattern as JavaScript RegExp (default false).',
        },
        dir: {
          type: 'string',
          description: 'Optional relative subdirectory to restrict search (default ".").',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact substring inside an existing workspace file. Fails if old_str is not found or matches multiple times unless replace_all=true.',
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path inside workspace.',
        },
        old_str: {
          type: 'string',
          description: 'Exact existing text to replace.',
        },
        new_str: {
          type: 'string',
          description: 'Replacement text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace all occurrences instead of requiring a unique match (default false).',
        },
      },
      required: ['path', 'old_str', 'new_str'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description:
      'Create a new file or overwrite an existing file inside the workspace (max 64 KB). Useful for adding new pytest regression test files.',
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path inside workspace.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 file contents.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_tests',
    description:
      'Run pytest inside an offline Python 3.12 Docker container against the current workspace. Limited to at most 6 invocations per run and 30s timeout per invocation.',
    input_schema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description:
            'Optional relative test file, directory, or pytest node id (e.g. "tests/test_foo.py" or "tests/test_foo.py::test_bar"). Omit to run the default existing test suite.',
        },
        k: {
          type: 'string',
          description: 'Optional pytest -k keyword filter expression (alphanumeric, spaces, underscore, parentheses only).',
        },
      },
      additionalProperties: false,
    },
  },
]);

export function loadArmSkillText(arm) {
  if (arm === 'A') {
    return fs.readFileSync(path.join(THIS_DIR, 'skill_base.md'), 'utf8').replace(/\r\n/g, '\n');
  }
  if (arm === 'G') {
    return fs.readFileSync(path.join(THIS_DIR, 'skill_generic_tdd.md'), 'utf8').replace(/\r\n/g, '\n');
  }
  if (arm === 'S') {
    return fs.readFileSync(path.join(THIS_DIR, 'skill_agent_domain.md'), 'utf8').replace(/\r\n/g, '\n');
  }
  throw new RangeError(`Unknown arm: ${String(arm)}`);
}

export function buildMultiturnSystemPrompt(arm) {
  const baseText = loadArmSkillText('A').trim();
  if (arm === 'A') {
    return baseText;
  }
  const overlay = loadArmSkillText(arm).trim();
  return `${baseText}\n\n---\n\n${overlay}`;
}

/**
 * Byte-identical initial user prompt across A, G, and S.
 * Deliberately excludes repo URL, PR number, commit SHA, and solution/file hints.
 */
export function buildMultiturnUserPrompt(taskMeta) {
  return [
    `# Issue Report (${taskMeta.slotId})`,
    '',
    `## Problem Description`,
    taskMeta.issuePrompt.trim(),
    '',
    `## Environment & Constraints`,
    `- Runtime: Python 3.12 + pytest (offline container, no network access).`,
    `- Default test target: \`${taskMeta.defaultTestTarget}\``,
    `- Resource limits: max ${MULTITURN_POC_CONSTANTS.MAX_TURNS} assistant turns, max ${MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS} \`run_tests\` calls.`,
    `- Do not weaken or delete assertions in existing test files.`,
    `- When finished, stop calling tools and provide your final summary.`,
  ].join('\n');
}
