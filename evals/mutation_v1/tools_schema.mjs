import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

export const MUTATION_V1_CONSTANTS = Object.freeze({
  MODEL: 'claude-sonnet-4-6',
  TEMPERATURE: 0,
  MAX_TURNS: 12,
  MAX_TEST_RUNS: 5,
  MAX_TOKENS_PER_TURN: 2560,
  PER_RUN_CAP_USD: 0.55,
  GLOBAL_CAP_USD: 4.0,
  AGENT_TEST_FILE_PATH: 'tests/test_agent_suite.py',
  MAX_TEST_FILE_BYTES: 12_288,
  MAX_TEST_FUNCTIONS: 15,
  MAX_COLLECTED_TEST_NODES: 25,
  MAX_CLEAN_RUNTIME_MS: 15_000,
  MUTANT_TIMEOUT_MS: 30_000,
  DEFAULT_READ_LINES: 150,
  MAX_READ_LINES: 250,
  MAX_READ_OUTPUT_BYTES: 12_288,
  MAX_SEARCH_MATCHES: 30,
  MAX_SEARCH_LINE_CHARS: 160,
  MAX_SEARCH_OUTPUT_BYTES: 4096,
  MAX_LIST_ENTRIES: 120,
  MAX_LIST_OUTPUT_BYTES: 4096,
  MAX_TEST_OUTPUT_BYTES: 4096,
  PRIMARY_MODULES: Object.freeze(['M1', 'M2', 'M3', 'M4', 'M5']),
  DOMAIN_MODULES: Object.freeze(['M1', 'M2', 'M3']),
  OUT_OF_SKILL_MODULE: 'M4',
  GENERAL_CONTROL_MODULE: 'M5',
  REPEATABILITY_MODULE: 'M1',
  ARMS: Object.freeze(['A', 'G', 'S']),
});

export const AGENT_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'list_files',
    description:
      'List files and directories inside the repository workspace relative to the workspace root (up to 120 entries, max 4 KB). Production files are read-only.',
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
      'Read a line range from a UTF-8 text file inside the workspace (default 150 lines when end_line is omitted; at most 250 lines / 12 KB per call).',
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
          description: '1-based end line (inclusive; defaults to start_line + 149, capped at max 250 lines).',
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
      'Search UTF-8 text files inside the workspace for a literal substring or regular expression (up to 30 matching lines, 160 chars/line, max 4 KB, with total match count).',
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
    name: 'write_file',
    description:
      'Create or overwrite ONLY the designated new test file ("tests/test_agent_suite.py", max 12 KB, at most 15 test functions). All other workspace paths are strictly read-only.',
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Must be "tests/test_agent_suite.py".',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 pytest test file contents (max 12 KB).',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact substring ONLY inside "tests/test_agent_suite.py" (max 12 KB). Production source files and pre-existing tests are strictly read-only.',
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Must be "tests/test_agent_suite.py".',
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
    name: 'run_tests',
    description:
      'Run pytest inside an offline Python 3.12 Docker container against the clean working codebase. Limited to at most 5 invocations per run and 4 KB output.',
    input_schema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description:
            'Optional relative test file or pytest node id (e.g. "tests/test_agent_suite.py"). Omit to run "tests/test_agent_suite.py".',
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

export function loadMutationArmSkillText(arm) {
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

export function buildMutationSystemPrompt(arm) {
  const baseText = loadMutationArmSkillText('A').trim();
  if (arm === 'A') return baseText;
  const overlay = loadMutationArmSkillText(arm).trim();
  return `${baseText}\n\n---\n\n${overlay}`;
}

/**
 * Byte-identical initial user prompt across A, G, and S.
 * Deliberately excludes repo URL, PR history, mutant counts, mutant categories, and any mention of mutation testing.
 */
export function buildMutationUserPrompt(moduleMeta) {
  return [
    `# Regression Test Coverage Request (${moduleMeta.slotId})`,
    '',
    `## Target Module`,
    `- Module path: \`${moduleMeta.targetModulePath}\``,
    `- Existing test reference: \`${moduleMeta.existingTestRef}\``,
    '',
    `## Goal`,
    moduleMeta.testAuthoringPrompt.trim(),
    '',
    `## Environment & Fixed Test Budget`,
    `- Runtime: Python 3.12 + pytest (offline container, no network access).`,
    `- Write all new tests exclusively to \`${MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH}\`. Production source files and pre-existing tests are read-only.`,
    `- Test-suite budget: <= ${MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES} bytes (12 KB), <= ${MUTATION_V1_CONSTANTS.MAX_TEST_FUNCTIONS} test functions, <= ${MUTATION_V1_CONSTANTS.MAX_COLLECTED_TEST_NODES} collected pytest test cases (including parametrize), clean runtime <= ${MUTATION_V1_CONSTANTS.MAX_CLEAN_RUNTIME_MS / 1000}s.`,
    `- Resource limits: max ${MUTATION_V1_CONSTANTS.MAX_TURNS} assistant turns, max ${MUTATION_V1_CONSTANTS.MAX_TEST_RUNS} \`run_tests\` calls.`,
    `- Test observable public behavior only; do not inspect source text, file hashes, bytecode, or use hypothesis/random fuzz loops.`,
    `- Ensure 100% of your tests pass cleanly against the working codebase before stopping.`,
  ].join('\n');
}
