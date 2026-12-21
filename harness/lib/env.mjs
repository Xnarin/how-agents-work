import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const CONFIG_DIR = path.join(ROOT_DIR, 'config');
export const PROMPTS_DIR = path.join(ROOT_DIR, 'prompts');
export const WORKSPACE_REPOS_DIR = path.join(ROOT_DIR, 'workspace_repos');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const COLLECTED_DIR = path.join(DATA_DIR, 'collected');
export const PASS1_DIR = path.join(DATA_DIR, 'pass1');
export const DOCS_DIR = path.join(ROOT_DIR, 'docs');
export const COST_LEDGER_PATH = path.join(DATA_DIR, 'cost_ledger.jsonl');

export function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function loadReposConfig() {
  return readJson(path.join(CONFIG_DIR, 'repos.json'));
}

export function loadTaxonomyConfig() {
  return readJson(path.join(CONFIG_DIR, 'taxonomy.json'));
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

export function filterRepos(repos, args) {
  if (args.repo) {
    const ids = new Set(String(args.repo).split(',').map((s) => s.trim().toLowerCase()));
    return repos.filter((r) => ids.has(r.id.toLowerCase()));
  }
  if (args.wave) {
    const waves = new Set(String(args.wave).split(',').map((s) => Number(s.trim())));
    return repos.filter((r) => waves.has(r.wave));
  }
  if (args.all) return repos;
  return repos.filter((r) => r.wave === 1);
}

export async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
