# Phase 4A Protocol — Build-Time Implementation Guard Pilot (`build_v1`)

> **Status:** Pre-registered & SHA-256 locked BEFORE designing concrete pilot tasks or hidden tests.  
> **Budget Cap:** **`$2.00` hard cap** (out of `$10.6445` remaining Experiment 3/4 budget; `$0` grading cost via deterministic local `node --test` execution).  
> **Model:** `claude-sonnet-4-6`, `temperature: 0`, `max_tokens: 4096`.

---

## 1. Research Question

> When an LLM implements realistic AI-agent runtime features in an existing codebase with public tests, does providing a procedural **Agent Build Contract Guard (`S`)** distilled from our 19 playbooks increase deterministic pass rate on **hidden contract tests** compared to both **Base (`A`)** and a length-/structure-matched **General Engineering Guard (`G`)**, without regressing public tests or over-engineering plain tasks?

## 2. Anti-Circularity & Lock Ordering Rule (Mandatory)

1. **`S`, `G`, this protocol, and prompt templates MUST be finalized and SHA-256 locked (`skill_lock.json`) BEFORE concrete tasks and hidden tests are written.**
2. **Never copy Chaos Lab (`labs/01-stream-tool-reliability/`) code or scenarios** into Phase 4A.
3. **Domain mix across the 5 pilot tasks (`T1..T5`):**
   - At most `1–2` tasks may involve streaming or tool retries.
   - Mix orthogonal agent runtime domains (parallel worker aggregation, checkpoint/resume replay, cancellation/isolation, permissions/allowlist, etc.).
   - Include at least **1 rule-absent / non-explicit agent contract task** (testing generalization rather than literal keyword lookup).
   - Include **1 Normal Control task (`T5`)** — an ordinary config/utility change with no hidden agent contract trap — to measure over-engineering and regression.
4. **Natural requirements (No Hint Leakage):** Task prompts must read like realistic feature requests or issue descriptions. Never name internal rule concepts or hidden edge cases in the prompt; every hidden test assertion must be justified by the existing starter code, JSDoc/interfaces, or explicit caller contracts.
5. **Pre-Run `$0` Local Calibration:** Before any live API call, verify locally for every contract task (`T1..T4`) that:
   - Reference implementation passes **100% of public + hidden tests**.
   - Plausible naive implementation passes **100% of public tests** and **fails hidden contract tests**.
   - For Normal Control (`T5`), clean minimal implementation passes **100% of public + hidden tests**.

---

## 3. Experimental Conditions & Parity (`A` vs. `G` vs. `S`)

| Arm | System Prefix | Code / Test Access | Public-Test Repair Budget |
|---|---|---|---|
| **`A` (Base)** | Base coding system prompt only | Identical starter files + public test file | Max `1` repair turn ONLY if Turn 1 fails a **public** test (hidden tests NEVER shown) |
| **`G` (Generic Control)** | Base + `skill_generic_control.md` (cached fixed prefix) | Identical | Identical |
| **`S` (Agent Build Skill)** | Base + `skill_agent_build.md` (cached fixed prefix) | Identical | Identical |

- All three arms receive byte-identical `userPrompt` per task, identical JSON output schema (`{ "files": { "<relpath>": "<full content>" }, "summary": "...", "unverified_risks": [...] }`), identical `max_tokens: 4096`, and identical public-test execution & repair budget.
- Hidden tests are strictly isolated outside the prompt and executed ONLY during post-run scoring inside a temporary sandbox workspace.

---

## 4. Execution Sequence, Cost Calibration & Hard Ceiling Stop

### Step A — Cost Calibration (`T1` × `A` first)
- Run `T1` (`A`) first and inspect actual USD cost.
- If projected `15`-call cost (allowing up to 1 repair turn on ~30% of calls) exceeds `$2.00`, **STOP immediately** and report before running further calls.

### Step B — Stage 1: Base Ceiling Check (`A` across ALL `5` tasks = `5` calls)
- Execute `A` on `T1..T5` and score deterministically via `node --test` (public + hidden tests).
- **HARD CEILING RULE (User-Mandated, Non-Negotiable):**
  - If **`Base (A)` achieves `>= 4 / 5` `Task PASS`** → **IMMEDIATE STOP (`STOP_CEILING_EFFECT`)**.
  - **DO NOT run `G` or `S`, and DO NOT replace or harden the tasks to manufacture a lower Base score.**

### Step C — Stage 2: Matched `G` & `S` Comparison (`10` calls across ALL `5` tasks)
- Only entered if **`Base (A) <= 3 / 5`**.
- Execute `G` and `S` across **ALL `5` tasks** (identical 5-task denominator — zero regression-to-the-mean filtering!).

---

## 5. Scoring & Pre-Registered Go / No-Go Decision Gate

Primary unit of analysis is **Task-level binary `Task PASS`** (`N = 5` tasks; sub-assertion counts are reported only as secondary diagnostics, never inflated as sample size):

```text
Task PASS =
  format_valid
  AND all public tests PASS (existing regressions + basic feature checks)
  AND all hidden contract tests PASS
```

### Go / No-Go Gate (ALL 6 MUST HOLD to Advance to Independent Phase 4B)

| # | Criterion | Threshold |
|---|---|---|
| 1 | No Ceiling Effect | `Base (A) <= 3 / 5` |
| 2 | `S` Overall Performance | `S >= 4 / 5` `Task PASS` |
| 3 | `S` vs. `A` Net Gain | `S - A >= +2` tasks |
| 4 | `S` vs. `G` Net Gain (Domain Knowledge Value) | `S - G >= +2` tasks |
| 5 | Zero Regressions & Normal Control | `0` public-test regressions on `S` AND `S` passes `T5` (Normal Control) |
| 6 | Cost Bound | `S` total spend `<= 1.5×` `A` total spend |

- **If ANY criterion fails:** **STOP (`NO_GO_PILOT_STOP`)**. Do NOT tune `S` to these 5 tasks or hunt for another favorable benchmark. Conclude the experimental program honestly and keep the 19 playbooks positioned for Design / Explanation / Human Reference.
- **If ALL 6 criteria hold:** This is still an exploratory pilot (`N = 5`), NOT proof of general efficacy. It unlocks **Phase 4B** (`10–15` brand-new unseen tasks from separate domains/repos, evaluated against both Single-Turn and Tool-Using Agentic Base within the remaining budget).
