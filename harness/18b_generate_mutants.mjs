/**
 * Skill-file-isolated AST & semantic-site mutant generator, fixed-seed PRNG shuffler,
 * deduplicator, and unmodified existing-test survival filter for Experiment 6 (mutation_v1).
 *
 * STRUCTURAL ISOLATION GUARANTEE:
 * This module MUST NEVER import, read, or reference any Arm A/G/S prompt file
 * or external reference playbook directory.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';

export const MUTATION_SPEC_PATH = path.join(ROOT_DIR, 'evals', 'mutation_v1', 'mutant_generation_spec.json');

/**
 * Deterministic xorshift128+ PRNG seeded strictly from SHA-256(seedString).
 * Matches mutant_generation_spec.json: sha256_seeded_xorshift128plus_fisher_yates.
 */
export function createSeededRng(seedString) {
  const digest = crypto.createHash('sha256').update(String(seedString), 'utf8').digest();
  let s0 = digest.readBigUInt64LE(0) || 0x9e3779b97f4a7c15n;
  let s1 = digest.readBigUInt64LE(8) || 0xbf58476d1ce4e5b9n;
  const MASK64 = (1n << 64n) - 1n;

  function nextUint64() {
    let x = s0;
    const y = s1;
    s0 = y;
    x ^= (x << 23n) & MASK64;
    x ^= x >> 17n;
    x ^= y ^ (y >> 26n);
    s1 = x & MASK64;
    return (s1 + y) & MASK64;
  }

  return {
    seedString: String(seedString),
    seedSha256: digest.toString('hex'),
    nextInt(maxExclusive) {
      if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
        throw new RangeError(`maxExclusive must be positive integer, got ${maxExclusive}`);
      }
      return Number(nextUint64() % BigInt(maxExclusive));
    },
  };
}

export function seededFisherYatesShuffle(items, seedString) {
  const arr = [...items];
  const rng = createSeededRng(seedString);
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = rng.nextInt(i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return { items: arr, seedString: rng.seedString, seedSha256: rng.seedSha256 };
}

export function computeNormalizedDiffHash(originalSource, mutatedSource) {
  const origLines = String(originalSource || '').replace(/\r\n/g, '\n').split('\n');
  const mutLines = String(mutatedSource || '').replace(/\r\n/g, '\n').split('\n');
  const hunks = [];
  const maxLen = Math.max(origLines.length, mutLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = origLines[i] ?? '';
    const b = mutLines[i] ?? '';
    if (a !== b) {
      hunks.push(`${i + 1}:-${a.trim()}|+${b.trim()}`);
    }
  }
  return crypto.createHash('sha256').update(hunks.join('\n'), 'utf8').digest('hex');
}

export function buildUnifiedDiff(relPath, originalSource, mutatedSource) {
  const origLines = String(originalSource || '').replace(/\r\n/g, '\n').split('\n');
  const mutLines = String(mutatedSource || '').replace(/\r\n/g, '\n').split('\n');
  const diffIndices = [];
  const maxLen = Math.max(origLines.length, mutLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    if ((origLines[i] ?? null) !== (mutLines[i] ?? null)) diffIndices.push(i);
  }
  if (diffIndices.length === 0) return '';
  const start = Math.max(0, diffIndices[0] - 2);
  const end = Math.min(maxLen - 1, diffIndices[diffIndices.length - 1] + 2);
  const out = [`--- a/${relPath}`, `+++ b/${relPath}`, `@@ -${start + 1},${end - start + 1} +${start + 1},${end - start + 1} @@`];
  for (let i = start; i <= end; i += 1) {
    const a = origLines[i];
    const b = mutLines[i];
    if (a === b) {
      out.push(` ${a ?? ''}`);
    } else {
      if (a !== undefined) out.push(`-${a}`);
      if (b !== undefined) out.push(`+${b}`);
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * Deduplication rule per mutant_generation_spec.json:
 * Reject any candidate whose normalized diff hash matches an accepted mutant OR
 * whose mutated AST statement span overlaps an already-accepted mutant in the same module.
 */
export function checkMutantDuplicate(candidate, acceptedMutants = []) {
  for (const acc of acceptedMutants) {
    if (candidate.normalizedDiffHash && acc.normalizedDiffHash && candidate.normalizedDiffHash === acc.normalizedDiffHash) {
      return { duplicate: true, reason: `identical_normalized_diff:${acc.mutantId || acc.candidateId}` };
    }
    const cStart = Number(candidate.stmtStartLine ?? candidate.lineno);
    const cEnd = Number(candidate.stmtEndLine ?? candidate.endLineno ?? candidate.lineno);
    const aStart = Number(acc.stmtStartLine ?? acc.lineno);
    const aEnd = Number(acc.stmtEndLine ?? acc.endLineno ?? acc.lineno);
    if (Number.isFinite(cStart) && Number.isFinite(cEnd) && Number.isFinite(aStart) && Number.isFinite(aEnd)) {
      if (cStart <= aEnd && aStart <= cEnd) {
        return {
          duplicate: true,
          reason: `overlapping_stmt_span(${cStart}-${cEnd} overlaps ${acc.mutantId || acc.candidateId} ${aStart}-${aEnd})`,
        };
      }
    }
  }
  return { duplicate: false, reason: null };
}

/**
 * Python 3.12 AST enumerator executed inside python:3.12-slim Docker (no host Python dependency).
 * Generates Stratum 1 (OP-01..OP-07) and Stratum 2 (FLT-D1..D6, FLT-G1..G6) single-site candidates.
 */
export const PYTHON_AST_ENUMERATOR_PY = `
import ast
import json
import sys

def build_line_offsets(src: str):
    lines = src.splitlines(keepends=True)
    offsets = [0]
    total = 0
    for ln in lines:
        total += len(ln.encode('utf-8'))
        offsets.append(total)
    return offsets

def to_byte_span(offsets, lineno, col, end_lineno, end_col):
    return offsets[lineno - 1] + col, offsets[end_lineno - 1] + end_col

def is_docstring_stmt(parent, stmt):
    if not isinstance(parent, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
        return False
    if not parent.body or parent.body[0] is not stmt:
        return False
    return isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str)

def is_logging_call(node):
    if not isinstance(node, ast.Call):
        return False
    fn = node.func
    if isinstance(fn, ast.Attribute):
        if fn.attr in ('debug', 'info', 'warning', 'warn', 'error', 'critical', 'exception', 'log'):
            if isinstance(fn.value, ast.Name) and fn.value.id in ('logging', 'logger', 'log', 'warnings', '_logger'):
                return True
            if isinstance(fn.value, ast.Attribute) and fn.value.attr in ('logger', 'log', '_logger'):
                return True
    return False

def is_type_checking_if(node):
    if not isinstance(node, ast.If):
        return False
    t = node.test
    if isinstance(t, ast.Name) and t.id == 'TYPE_CHECKING':
        return True
    if isinstance(t, ast.Attribute) and t.attr == 'TYPE_CHECKING':
        return True
    return False

def compile_ok(src_text: str) -> bool:
    try:
        compile(src_text, '<mutant>', 'exec')
        return True
    except SyntaxError:
        return False

def replace_span(raw_bytes: bytes, start_b: int, end_b: int, replacement: str):
    out = raw_bytes[:start_b] + replacement.encode('utf-8') + raw_bytes[end_b:]
    return out.decode('utf-8')

def main():
    mod_path = sys.argv[1]
    include_s2a = sys.argv[2] == '1'
    with open(mod_path, 'r', encoding='utf-8') as fh:
        src = fh.read().replace('\\r\\n', '\\n')
    raw = src.encode('utf-8')
    offsets = build_line_offsets(src)
    tree = ast.parse(src)

    # Track parent & enclosing statement
    parent_map = {}
    for p in ast.walk(tree):
        for ch in ast.iter_child_nodes(p):
            parent_map[ch] = p

    excluded_nodes = set()
    def mark_subtree(n):
        for sub in ast.walk(n):
            excluded_nodes.add(sub)

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in ('__repr__', '__str__'):
                mark_subtree(node)
                continue
            if node.returns is not None:
                mark_subtree(node.returns)
            for a in (node.args.posonlyargs + node.args.args + node.args.kwonlyargs):
                if a.annotation is not None:
                    mark_subtree(a.annotation)
            if node.args.vararg and node.args.vararg.annotation:
                mark_subtree(node.args.vararg.annotation)
            if node.args.kwarg and node.args.kwarg.annotation:
                mark_subtree(node.args.kwarg.annotation)
        elif isinstance(node, ast.AnnAssign) and node.annotation is not None:
            mark_subtree(node.annotation)
        elif is_type_checking_if(node):
            mark_subtree(node)
        elif is_logging_call(node):
            mark_subtree(node)
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.body and is_docstring_stmt(node, node.body[0]):
                mark_subtree(node.body[0])

    def enclosing_stmt(n):
        cur = n
        while cur is not None:
            if isinstance(cur, ast.stmt):
                return cur
            cur = parent_map.get(cur)
        return n

    def enclosing_func_name(n):
        cur = n
        while cur is not None:
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return cur.name
            cur = parent_map.get(cur)
        return '<module>'

    candidates = []
    seen_local = set()

    def add_cand(stratum, op_id, variant, node, start_b, end_b, replacement, description):
        orig_frag = raw[start_b:end_b].decode('utf-8')
        if orig_frag == replacement:
            return
        mutated = replace_span(raw, start_b, end_b, replacement)
        if mutated == src or not compile_ok(mutated):
            return
        stmt = enclosing_stmt(node)
        compound_types = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.ExceptHandler, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        span_node = node if isinstance(stmt, compound_types) else stmt
        key = (stratum, op_id, node.lineno, node.col_offset, variant, replacement)
        if key in seen_local:
            return
        seen_local.add(key)
        candidates.append({
            'stratum': stratum,
            'operatorId': op_id,
            'variant': variant,
            'functionName': enclosing_func_name(node),
            'lineno': int(node.lineno),
            'colOffset': int(node.col_offset),
            'endLineno': int(getattr(node, 'end_lineno', node.lineno)),
            'endColOffset': int(getattr(node, 'end_col_offset', node.col_offset)),
            'stmtStartLine': int(getattr(span_node, 'lineno', node.lineno)),
            'stmtEndLine': int(getattr(span_node, 'end_lineno', node.lineno)),
            'originalSnippet': orig_frag[:120],
            'mutatedSnippet': replacement[:120],
            'description': description,
            'mutatedSource': mutated,
        })

    # ---- STRATUM 1: OP-01 .. OP-07 ----
    for node in ast.walk(tree):
        if node in excluded_nodes or not hasattr(node, 'lineno') or not hasattr(node, 'end_lineno'):
            continue

        # OP-01: arithmetic_swap (+ <-> -, * <-> //)
        if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub, ast.Mult, ast.FloorDiv)):
            # Skip string concatenation for + -> -
            if isinstance(node.op, ast.Add) and (
                (isinstance(node.left, ast.Constant) and isinstance(node.left.value, str)) or
                (isinstance(node.right, ast.Constant) and isinstance(node.right.value, str))
            ):
                pass
            else:
                ls, le = to_byte_span(offsets, node.left.lineno, node.left.col_offset, node.left.end_lineno, node.left.end_col_offset)
                rs, re = to_byte_span(offsets, node.right.lineno, node.right.col_offset, node.right.end_lineno, node.right.end_col_offset)
                between = raw[le:rs].decode('utf-8')
                swap_map = {ast.Add: ('+', '-'), ast.Sub: ('-', '+'), ast.Mult: ('*', '//'), ast.FloorDiv: ('//', '*')}
                old_op, new_op = swap_map[type(node.op)]
                if old_op in between:
                    new_between = between.replace(old_op, new_op, 1)
                    add_cand('S1', 'OP-01', f'{old_op}_to_{new_op}', node, le, rs, new_between, f'Swap arithmetic {old_op} to {new_op}')

        # OP-02: comparison_swap (< <-> <=, > <-> >=, == <-> !=, is <-> is not)
        elif isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
            op = node.ops[0]
            ls, le = to_byte_span(offsets, node.left.lineno, node.left.col_offset, node.left.end_lineno, node.left.end_col_offset)
            rs, re = to_byte_span(offsets, node.comparators[0].lineno, node.comparators[0].col_offset, node.comparators[0].end_lineno, node.comparators[0].end_col_offset)
            between = raw[le:rs].decode('utf-8')
            comp_map = {
                ast.Lt: ('<', '<='), ast.LtE: ('<=', '<'),
                ast.Gt: ('>', '>='), ast.GtE: ('>=', '>'),
                ast.Eq: ('==', '!='), ast.NotEq: ('!=', '=='),
                ast.Is: ('is', 'is not'), ast.IsNot: ('is not', 'is'),
            }
            if type(op) in comp_map:
                old_op, new_op = comp_map[type(op)]
                if old_op in between:
                    new_between = between.replace(old_op, new_op, 1)
                    add_cand('S1', 'OP-02', f'{old_op}_to_{new_op}', node, le, rs, new_between, f'Swap comparison {old_op} to {new_op}')

        # OP-03: boolean_logic (and <-> or, remove unary not, True <-> False)
        elif isinstance(node, ast.BoolOp) and len(node.values) >= 2:
            v0, v1 = node.values[0], node.values[1]
            _, le = to_byte_span(offsets, v0.lineno, v0.col_offset, v0.end_lineno, v0.end_col_offset)
            rs, _ = to_byte_span(offsets, v1.lineno, v1.col_offset, v1.end_lineno, v1.end_col_offset)
            between = raw[le:rs].decode('utf-8')
            old_op, new_op = ('and', 'or') if isinstance(node.op, ast.And) else ('or', 'and')
            if old_op in between:
                add_cand('S1', 'OP-03', f'{old_op}_to_{new_op}', node, le, rs, between.replace(old_op, new_op, 1), f'Swap boolean {old_op} to {new_op}')
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
            osb, oeb = to_byte_span(offsets, node.operand.lineno, node.operand.col_offset, node.operand.end_lineno, node.operand.end_col_offset)
            operand_txt = raw[osb:oeb].decode('utf-8')
            add_cand('S1', 'OP-03', 'remove_not', node, sb, eb, f'({operand_txt})', 'Remove unary not')
        elif isinstance(node, ast.Constant) and isinstance(node.value, bool):
            sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
            new_val = 'False' if node.value else 'True'
            add_cand('S1', 'OP-03', f'{node.value}_to_{new_val}', node, sb, eb, new_val, f'Flip boolean literal {node.value} to {new_val}')

        # OP-04: boundary_integer (0 <-> 1, n -> n+1 / n-1)
        elif isinstance(node, ast.Constant) and type(node.value) is int:
            sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
            n = node.value
            if n == 0:
                add_cand('S1', 'OP-04', 'int_0_to_1', node, sb, eb, '1', 'Boundary integer 0 -> 1')
            elif n == 1:
                add_cand('S1', 'OP-04', 'int_1_to_0', node, sb, eb, '0', 'Boundary integer 1 -> 0')
                add_cand('S1', 'OP-04', 'int_1_to_2', node, sb, eb, '2', 'Boundary integer 1 -> 2')
            elif -100000 <= n <= 100000:
                add_cand('S1', 'OP-04', f'int_{n}_plus_1', node, sb, eb, str(n + 1), f'Boundary integer {n} -> {n + 1}')
                add_cand('S1', 'OP-04', f'int_{n}_minus_1', node, sb, eb, str(n - 1), f'Boundary integer {n} -> {n - 1}')

        # OP-05: return_none
        elif isinstance(node, ast.Return) and node.value is not None:
            if not (isinstance(node.value, ast.Constant) and node.value.value is None):
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                add_cand('S1', 'OP-05', 'return_none', node, sb, eb, 'return None', 'Replace return expression with return None')

        # OP-06: branch_and_reraise
        elif isinstance(node, ast.If):
            tsb, teb = to_byte_span(offsets, node.test.lineno, node.test.col_offset, node.test.end_lineno, node.test.end_col_offset)
            test_txt = raw[tsb:teb].decode('utf-8')
            add_cand('S1', 'OP-06', 'negate_if', node, tsb, teb, f'not ({test_txt})', 'Negate if condition')
        elif isinstance(node, ast.Raise) and node.exc is None:
            p = parent_map.get(node)
            in_except = False
            cur = p
            while cur is not None:
                if isinstance(cur, ast.ExceptHandler):
                    in_except = True
                    break
                cur = parent_map.get(cur)
            if in_except:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                add_cand('S1', 'OP-06', 'drop_bare_reraise', node, sb, eb, 'pass', 'Replace bare raise in except with pass')

        # OP-07: slice_bound
        elif isinstance(node, ast.Slice):
            if node.lower is not None and node.upper is None and node.step is None:
                lsb, leb = to_byte_span(offsets, node.lower.lineno, node.lower.col_offset, node.lower.end_lineno, node.lower.end_col_offset)
                ltxt = raw[lsb:leb].decode('utf-8')
                add_cand('S1', 'OP-07', 'slice_lower_plus_1', node, lsb, leb, f'({ltxt}) + 1', 'Shift slice lower bound +1')
            elif node.upper is not None and node.step is None:
                usb, ueb = to_byte_span(offsets, node.upper.lineno, node.upper.col_offset, node.upper.end_lineno, node.upper.end_col_offset)
                utxt = raw[usb:ueb].decode('utf-8')
                add_cand('S1', 'OP-07', 'slice_upper_minus_1', node, usb, ueb, f'({utxt}) - 1', 'Shift slice upper bound -1')

    # ---- STRATUM 2a (Domain Runtime Fault Taxonomy: FLT-D1..D6, M1-M3 only) ----
    if include_s2a:
        for node in ast.walk(tree):
            if node in excluded_nodes or not hasattr(node, 'lineno') or not hasattr(node, 'end_lineno'):
                continue

            # FLT-D1: async cancel or exception suppression (widen/suppress exception or skip raise)
            if isinstance(node, ast.ExceptHandler):
                if node.type is not None:
                    tsb, teb = to_byte_span(offsets, node.type.lineno, node.type.col_offset, node.type.end_lineno, node.type.end_col_offset)
                    type_txt = raw[tsb:teb].decode('utf-8')
                    if 'BaseException' not in type_txt:
                        add_cand('S2a', 'FLT-D1', 'catch_base_exception', node, tsb, teb, 'BaseException', f'Widen except {type_txt} to BaseException (swallows CancelledError)')
                for stmt in node.body:
                    if isinstance(stmt, ast.Raise):
                        sb, eb = to_byte_span(offsets, stmt.lineno, stmt.col_offset, stmt.end_lineno, stmt.end_col_offset)
                        add_cand('S2a', 'FLT-D1', 'suppress_except_raise', stmt, sb, eb, 'pass', 'Suppress raise inside except handler')

            # FLT-D2: finally / cleanup omission (skip cleanup call or finalbody)
            elif isinstance(node, ast.Try) and node.finalbody:
                for stmt in node.finalbody:
                    if isinstance(stmt, (ast.Expr, ast.Assign, ast.If)):
                        sb, eb = to_byte_span(offsets, stmt.lineno, stmt.col_offset, stmt.end_lineno, stmt.end_col_offset)
                        add_cand('S2a', 'FLT-D2', 'omit_finally_stmt', stmt, sb, eb, 'pass', 'Omit cleanup statement in finally block')
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in ('__exit__', '__aexit__', 'close', 'aclose', 'close_all', 'shutdown'):
                if len(node.body) >= 1:
                    first_exec = node.body[1] if (len(node.body) > 1 and is_docstring_stmt(node, node.body[0])) else node.body[0]
                    is_ellipsis = isinstance(first_exec, ast.Expr) and isinstance(first_exec.value, ast.Constant) and first_exec.value.value is Ellipsis
                    if not isinstance(first_exec, ast.Pass) and not is_ellipsis and first_exec not in excluded_nodes:
                        sb, eb = to_byte_span(offsets, first_exec.lineno, first_exec.col_offset, first_exec.end_lineno, first_exec.end_col_offset)
                        add_cand('S2a', 'FLT-D2', f'omit_{node.name}_body_stmt', first_exec, sb, eb, 'pass', f'Omit cleanup statement inside {node.name}')

            # FLT-D3: cross-call mutable state leak (omit reset/clear/pop or share state assignment)
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute):
                attr = node.value.func.attr
                if attr in ('clear', 'pop', 'remove', 'discard', 'reset'):
                    sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                    add_cand('S2a', 'FLT-D3', f'omit_state_{attr}', node, sb, eb, 'pass', f'Omit state cleanup call .{attr}() causing cross-call state leak')
            elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Attribute):
                if isinstance(node.targets[0].value, ast.Name) and node.targets[0].value.id == 'self':
                    if isinstance(node.value, ast.Constant) and node.value.value in (None, False, 0, ''):
                        fn = enclosing_func_name(node)
                        if fn != '__init__':
                            sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                            add_cand('S2a', 'FLT-D3', f'omit_self_reset_{node.targets[0].attr}', node, sb, eb, 'pass', f'Omit resetting self.{node.targets[0].attr} in {fn}')

            # FLT-D4: incomplete/partial stream or response check bypass (break/early-exit/status guard)
            elif isinstance(node, ast.If):
                tsb, teb = to_byte_span(offsets, node.test.lineno, node.test.col_offset, node.test.end_lineno, node.test.end_col_offset)
                test_txt = raw[tsb:teb].decode('utf-8')
                body_has_raise = any(isinstance(s, ast.Raise) for s in node.body)
                body_has_break_or_ret = any(isinstance(s, (ast.Break, ast.Return)) for s in node.body)
                low = test_txt.lower()
                if body_has_raise and any(k in low for k in ('status', 'ok', 'eof', 'chunk', 'stream', 'closed', 'empty', 'error', 'valid', 'allowed', 'not ')):
                    # FLT-D5 for policy/validation fail-open, FLT-D4 for stream/status/eof
                    fclass = 'FLT-D4' if any(k in low for k in ('status', 'eof', 'chunk', 'stream', 'closed')) else 'FLT-D5'
                    sb, eb = to_byte_span(offsets, node.body[0].lineno, node.body[0].col_offset, node.body[0].end_lineno, node.body[0].end_col_offset)
                    if isinstance(node.body[0], ast.Raise):
                        add_cand('S2a', fclass, 'bypass_guard_raise', node.body[0], sb, eb, 'pass', f'Bypass {fclass} guard raise under ({test_txt[:50]})')
                elif body_has_break_or_ret and any(k in low for k in ('attempt', 'retry', 'retries', 'delay', 'timeout', 'max', 'limit', 'stop', 'count')):
                    # FLT-D6: loop/retry/timeout budget off-by-one or bypass
                    if isinstance(node.test, ast.Compare) and len(node.test.ops) == 1:
                        op = node.test.ops[0]
                        _, le = to_byte_span(offsets, node.test.left.lineno, node.test.left.col_offset, node.test.left.end_lineno, node.test.left.end_col_offset)
                        rs, _ = to_byte_span(offsets, node.test.comparators[0].lineno, node.test.comparators[0].col_offset, node.test.comparators[0].end_lineno, node.test.comparators[0].end_col_offset)
                        between = raw[le:rs].decode('utf-8')
                        if isinstance(op, ast.GtE) and '>=' in between:
                            add_cand('S2a', 'FLT-D6', 'budget_gte_to_gt', node.test, le, rs, between.replace('>=', '>', 1), 'Off-by-one budget bound >= -> >')
                        elif isinstance(op, ast.Gt) and '>' in between:
                            add_cand('S2a', 'FLT-D6', 'budget_gt_to_gte', node.test, le, rs, between.replace('>', '>=', 1), 'Off-by-one budget bound > -> >=')
                        elif isinstance(op, ast.LtE) and '<=' in between:
                            add_cand('S2a', 'FLT-D6', 'budget_lte_to_lt', node.test, le, rs, between.replace('<=', '<', 1), 'Off-by-one budget bound <= -> <')
                        elif isinstance(op, ast.Lt) and '<' in between:
                            add_cand('S2a', 'FLT-D6', 'budget_lt_to_lte', node.test, le, rs, between.replace('<', '<=', 1), 'Off-by-one budget bound < -> <=')
                    elif isinstance(node.body[0], (ast.Return, ast.Break)):
                        add_cand('S2a', 'FLT-D6', 'bypass_budget_guard', node, tsb, teb, 'False', f'Disable retry/timeout budget check ({test_txt[:50]})')
                elif isinstance(node.test, ast.Compare) and len(node.body) == 1 and isinstance(node.body[0], ast.Assign):
                    fn_ctx = enclosing_func_name(node).lower()
                    if any(k in fn_ctx for k in ('stop', 'wait', 'retry', 'timeout', 'limit', 'attempt', 'delay', 'backoff', 'budget', 'sleep')):
                        sb, eb = to_byte_span(offsets, node.body[0].lineno, node.body[0].col_offset, node.body[0].end_lineno, node.body[0].end_col_offset)
                        add_cand('S2a', 'FLT-D6', 'drop_clamp_assign', node.body[0], sb, eb, 'pass', f'Drop clamp assignment in {fn_ctx} (allows unbounded/negative delay or budget)')
                elif body_has_raise and len(node.body) == 1 and isinstance(node.body[0], ast.Raise):
                    fn_ctx = enclosing_func_name(node).lower()
                    if any(k in fn_ctx or k in low for k in ('wrap', 'reject', 'retry', 'conn', 'session', 'client', 'lock', 'state', 'close')):
                        sb, eb = to_byte_span(offsets, node.body[0].lineno, node.body[0].col_offset, node.body[0].end_lineno, node.body[0].end_col_offset)
                        add_cand('S2a', 'FLT-D5', 'bypass_policy_raise', node.body[0], sb, eb, 'pass', f'Bypass guard raise in {fn_ctx} under ({test_txt[:45]})')

            # FLT-D6 also on return comparisons / AugAssign in retry/stop/wait/timeout/attempt/limit functions
            elif isinstance(node, ast.Return) and isinstance(node.value, ast.Compare) and len(node.value.ops) == 1:
                fn_ctx = enclosing_func_name(node).lower()
                if any(k in fn_ctx for k in ('stop', 'wait', 'retry', 'timeout', 'limit', 'attempt', 'delay', 'backoff', 'budget')):
                    op = node.value.ops[0]
                    _, le = to_byte_span(offsets, node.value.left.lineno, node.value.left.col_offset, node.value.left.end_lineno, node.value.left.end_col_offset)
                    rs, _ = to_byte_span(offsets, node.value.comparators[0].lineno, node.value.comparators[0].col_offset, node.value.comparators[0].end_lineno, node.value.comparators[0].end_col_offset)
                    between = raw[le:rs].decode('utf-8')
                    cmp_swap = {ast.GtE: ('>=', '>'), ast.Gt: ('>', '>='), ast.LtE: ('<=', '<'), ast.Lt: ('<', '<=')}
                    if type(op) in cmp_swap and cmp_swap[type(op)][0] in between:
                        o_op, n_op = cmp_swap[type(op)]
                        add_cand('S2a', 'FLT-D6', f'ret_budget_{o_op}_to_{n_op}', node.value, le, rs, between.replace(o_op, n_op, 1), f'Off-by-one retry/stop/timeout bound {o_op} -> {n_op}')
            elif isinstance(node, ast.AugAssign) and isinstance(node.op, ast.Add) and isinstance(node.target, ast.Name):
                if any(k in node.target.id.lower() for k in ('attempt', 'retry', 'retries', 'count', 'tries', 'step')):
                    sb, eb = to_byte_span(offsets, node.value.lineno, node.value.col_offset, node.value.end_lineno, node.value.end_col_offset)
                    vtxt = raw[sb:eb].decode('utf-8')
                    add_cand('S2a', 'FLT-D6', f'double_inc_{node.target.id}', node, sb, eb, f'({vtxt}) + 1', f'Off-by-one increment on {node.target.id}')
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ('min', 'max') and len(node.args) == 2:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                a0s, a0e = to_byte_span(offsets, node.args[0].lineno, node.args[0].col_offset, node.args[0].end_lineno, node.args[0].end_col_offset)
                fn_ctx = enclosing_func_name(node).lower()
                snippet = raw[sb:eb].decode('utf-8').lower()
                if any(k in fn_ctx or k in snippet for k in ('wait', 'delay', 'timeout', 'retry', 'backoff', 'limit', 'max', 'sleep')):
                    add_cand('S2a', 'FLT-D6', f'drop_{node.func.id}_cap', node, sb, eb, raw[a0s:a0e].decode('utf-8'), f'Drop {node.func.id}() cap on delay/timeout/retry bound')

    # ---- STRATUM 2b (General / Out-of-Skill Fault Taxonomy: FLT-G1..G6, M1-M5) ----
    for node in ast.walk(tree):
        if node in excluded_nodes or not hasattr(node, 'lineno') or not hasattr(node, 'end_lineno'):
            continue

        # FLT-G1: falsy_vs_none_conflation (x is None -> not x, x is not None -> bool(x))
        if isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
            op = node.ops[0]
            comp = node.comparators[0]
            if isinstance(comp, ast.Constant) and comp.value is None and isinstance(op, (ast.Is, ast.IsNot)):
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                lsb, leb = to_byte_span(offsets, node.left.lineno, node.left.col_offset, node.left.end_lineno, node.left.end_col_offset)
                ltxt = raw[lsb:leb].decode('utf-8')
                if isinstance(op, ast.Is):
                    add_cand('S2b', 'FLT-G1', 'is_none_to_not', node, sb, eb, f'(not ({ltxt}))', 'Conflate is None with falsiness (not x)')
                else:
                    add_cand('S2b', 'FLT-G1', 'is_not_none_to_bool', node, sb, eb, f'bool({ltxt})', 'Conflate is not None with truthiness (bool(x))')

        # FLT-G2: caller_collection_inplace_mutation (remove .copy() / dict(x) / list(x))
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Attribute) and node.func.attr == 'copy' and len(node.args) == 0 and len(node.keywords) == 0:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                vsb, veb = to_byte_span(offsets, node.func.value.lineno, node.func.value.col_offset, node.func.value.end_lineno, node.func.value.end_col_offset)
                add_cand('S2b', 'FLT-G2', 'drop_dot_copy', node, sb, eb, raw[vsb:veb].decode('utf-8'), 'Remove defensive .copy() causing caller mutation')
            elif isinstance(node.func, ast.Name) and node.func.id in ('dict', 'list', 'set') and len(node.args) == 1 and len(node.keywords) == 0:
                if isinstance(node.args[0], (ast.Name, ast.Attribute)):
                    sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                    asb, aeb = to_byte_span(offsets, node.args[0].lineno, node.args[0].col_offset, node.args[0].end_lineno, node.args[0].end_col_offset)
                    add_cand('S2b', 'FLT-G2', f'drop_{node.func.id}_copy', node, sb, eb, raw[asb:aeb].decode('utf-8'), f'Remove defensive {node.func.id}() wrapper')

            # FLT-G3: isinstance / equality protocol
            elif isinstance(node.func, ast.Name) and node.func.id == 'isinstance' and len(node.args) == 2:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                add_cand('S2b', 'FLT-G3', 'isinstance_always_false', node, sb, eb, 'False', 'Break isinstance() type dispatch check')

            # FLT-G4: string/encoding/newline normalization drop
            elif isinstance(node.func, ast.Attribute) and node.func.attr in ('strip', 'lstrip', 'rstrip', 'lower', 'upper', 'casefold', 'replace'):
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                vsb, veb = to_byte_span(offsets, node.func.value.lineno, node.func.value.col_offset, node.func.value.end_lineno, node.func.value.end_col_offset)
                add_cand('S2b', 'FLT-G4', f'drop_str_{node.func.attr}', node, sb, eb, raw[vsb:veb].decode('utf-8'), f'Drop string normalization .{node.func.attr}()')
            elif isinstance(node.func, ast.Attribute) and node.func.attr == 'split' and len(node.args) == 1 and len(node.keywords) == 0:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                vsb, veb = to_byte_span(offsets, node.func.value.lineno, node.func.value.col_offset, node.func.value.end_lineno, node.func.value.end_col_offset)
                add_cand('S2b', 'FLT-G4', 'drop_str_split', node, sb, eb, f'[{raw[vsb:veb].decode("utf-8")}]', 'Bypass string .split() delimiter tokenization')

            # FLT-G5: config/default override precedence bug (dict.get(k, default) -> dict.get(k))
            elif isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and len(node.args) == 2 and len(node.keywords) == 0:
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                vsb, veb = to_byte_span(offsets, node.func.value.lineno, node.func.value.col_offset, node.func.value.end_lineno, node.func.value.end_col_offset)
                a0s, a0e = to_byte_span(offsets, node.args[0].lineno, node.args[0].col_offset, node.args[0].end_lineno, node.args[0].end_col_offset)
                add_cand('S2b', 'FLT-G5', 'drop_dict_get_default', node, sb, eb, f'{raw[vsb:veb].decode("utf-8")}.get({raw[a0s:a0e].decode("utf-8")})', 'Drop explicit default in .get(k, default)')

        # FLT-G5 also: a or b precedence swap -> b or a, and ternary fallback (val if cond else default -> default)
        elif isinstance(node, ast.IfExp) and isinstance(node.test, ast.Name):
            sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
            osb, oeb = to_byte_span(offsets, node.orelse.lineno, node.orelse.col_offset, node.orelse.end_lineno, node.orelse.end_col_offset)
            add_cand('S2b', 'FLT-G5', 'ifexp_always_default', node, sb, eb, raw[osb:oeb].decode('utf-8'), 'Return fallback default unconditionally in ternary expression')
        elif isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or) and len(node.values) == 2:
            if not isinstance(parent_map.get(node), (ast.If, ast.While, ast.Assert)):
                sb, eb = to_byte_span(offsets, node.lineno, node.col_offset, node.end_lineno, node.end_col_offset)
                v0s, v0e = to_byte_span(offsets, node.values[0].lineno, node.values[0].col_offset, node.values[0].end_lineno, node.values[0].end_col_offset)
                v1s, v1e = to_byte_span(offsets, node.values[1].lineno, node.values[1].col_offset, node.values[1].end_lineno, node.values[1].end_col_offset)
                add_cand('S2b', 'FLT-G5', 'swap_or_fallback_precedence', node, sb, eb, f'({raw[v1s:v1e].decode("utf-8")} or {raw[v0s:v0e].decode("utf-8")})', 'Invert override/default fallback precedence in (a or b)')

        # FLT-G6: empty input / boundary index guard (if not seq: return / len(x) == 0 / len(x) > 0)
        elif isinstance(node, ast.If) and isinstance(node.test, ast.UnaryOp) and isinstance(node.test.op, ast.Not):
            if any(isinstance(s, (ast.Return, ast.Raise, ast.Continue, ast.Break)) for s in node.body):
                tsb, teb = to_byte_span(offsets, node.test.lineno, node.test.col_offset, node.test.end_lineno, node.test.end_col_offset)
                add_cand('S2b', 'FLT-G6', 'disable_empty_guard', node, tsb, teb, 'False', 'Disable empty-input guard (if not x)')
        elif isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.left, ast.Call) and isinstance(node.left.func, ast.Name) and node.left.func.id == 'len':
            op = node.ops[0]
            _, le = to_byte_span(offsets, node.left.lineno, node.left.col_offset, node.left.end_lineno, node.left.end_col_offset)
            rs, _ = to_byte_span(offsets, node.comparators[0].lineno, node.comparators[0].col_offset, node.comparators[0].end_lineno, node.comparators[0].end_col_offset)
            between = raw[le:rs].decode('utf-8')
            lmap = {ast.Gt: ('>', '>='), ast.GtE: ('>=', '>'), ast.Lt: ('<', '<='), ast.LtE: ('<=', '<'), ast.Eq: ('==', '!='), ast.NotEq: ('!=', '==')}
            if type(op) in lmap and lmap[type(op)][0] in between:
                o_op, n_op = lmap[type(op)]
                add_cand('S2b', 'FLT-G6', f'len_bound_{o_op}_to_{n_op}', node, le, rs, between.replace(o_op, n_op, 1), f'Boundary length comparison len(...) {o_op} -> {n_op}')

    candidates.sort(key=lambda c: (c['stratum'], c['operatorId'], c['lineno'], c['colOffset'], c['variant']))
    print(json.dumps(candidates))

if __name__ == '__main__':
    main()
`;

export function enumerateModuleMutantsViaDocker({
  dockerImage,
  t0DirAbs,
  targetModuleRelPath,
  includeStratum2a = false,
}) {
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-ast-'));
  try {
    const scriptPath = path.join(scriptDir, 'enum_mutants.py');
    fs.writeFileSync(scriptPath, PYTHON_AST_ENUMERATOR_PY, 'utf8');
    const res = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '-v',
        `${t0DirAbs}:/repo:ro`,
        '-v',
        `${scriptDir}:/script:ro`,
        dockerImage,
        'python',
        '/script/enum_mutants.py',
        `/repo/${targetModuleRelPath}`,
        includeStratum2a ? '1' : '0',
      ],
      { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, timeout: 60000 }
    );
    if (res.status !== 0) {
      throw new Error(`AST enumerator failed (exit=${res.status}): ${res.stderr || res.stdout}`);
    }
    const origSource = fs.readFileSync(path.join(t0DirAbs, targetModuleRelPath), 'utf8').replace(/\r\n/g, '\n');
    const rawList = JSON.parse(res.stdout);
    return rawList.map((c, idx) => ({
      ...c,
      candidateIndex: idx,
      candidateKey: `${c.stratum}:${c.operatorId}:L${c.lineno}C${c.colOffset}:${c.variant}`,
      normalizedDiffHash: computeNormalizedDiffHash(origSource, c.mutatedSource),
      unifiedDiff: buildUnifiedDiff(targetModuleRelPath, origSource, c.mutatedSource),
    }));
  } finally {
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
}

export function testMutantAgainstExistingTests({
  dockerImage,
  t0DirAbs,
  targetModuleRelPath,
  mutatedSource,
  existingPytestArgs = ['pytest', '-q', '-o', 'cache_dir=/tmp/pc', 'tests'],
  timeoutMs = 30000,
}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-surv-'));
  try {
    const containerName = 'gitself-surv-' + crypto.randomUUID();
    const mutFile = path.join(workDir, 'mutated_target.py');
    fs.writeFileSync(mutFile, mutatedSource, 'utf8');
    const t0 = Date.now();
    const res = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        containerName,
        '--network=none',
        '-v',
        `${t0DirAbs.replace(/\\/g, '/')}:/repo:ro`,
        '-v',
        `${mutFile.replace(/\\/g, '/')}:/repo/${targetModuleRelPath}:ro`,
        '--tmpfs',
        '/tmp:rw,size=128m',
        '-w',
        '/repo',
        '-e',
        'HOME=/tmp',
        '-e',
        'PYTHONDONTWRITEBYTECODE=1',
        dockerImage,
        ...existingPytestArgs,
      ],
      { encoding: 'utf8', timeout: timeoutMs }
    );
    const durationMs = Date.now() - t0;
    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
    if (timedOut) {
      const cleanup = spawnSync('docker', ['rm', '-f', containerName], {
        encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
      const alreadyRemoved = cleanup.status === 1 && cleanup.stderr?.includes('No such container: ' + containerName);
      if (cleanup.error || (cleanup.status !== 0 && !alreadyRemoved)) {
        throw new Error(`Docker timeout cleanup failed for ${containerName}: ${cleanup.error?.message || cleanup.stderr}`);
      }
    }
    return {
      survived: !timedOut && res.status === 0,
      timedOut,
      exitCode: res.status,
      durationMs,
      outputTail: `${res.stdout || ''}\n${res.stderr || ''}`.trim().split(/\r?\n/).slice(-8).join('\n'),
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function buildShuffledStrataPools({ slotId, candidates, seedPrefix = 'mutation_v1_seed_42' }) {
  const pools = {};
  for (const st of ['S1', 'S2a', 'S2b']) {
    const subset = candidates.filter((c) => c.stratum === st);
    const seed = `${seedPrefix}:${slotId}:${st}`;
    pools[st] = seededFisherYatesShuffle(subset, seed);
  }
  return pools;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(
    JSON.stringify(
      {
        tool: 'harness/18b_generate_mutants.mjs',
        skillFileIsolated: true,
        specPath: MUTATION_SPEC_PATH,
      },
      null,
      2
    )
  );
}
