# Phase 2 — Track B Independent Exploratory Evaluation Report (`track_b_v1`)

> **Dataset:** `20` real unseen Agent-Contract **Introducing PR Diffs (`T0 → T1`)** (`10` repos, `max <= 3/repo`, `15 HIGH / 5 MEDIUM` confidence, `3 exact / 9 partial / 8 absent` rule coverage) + **`15` Normal Change PRs** (`8` agent repos: `6` overlapping with Defect repos + `2` additional, `12` repos total; warning-fatigue control)  
> **Execution:** `105/105 SETTLED` · `0 HELD_UNCERTAIN` · Stage cost **`$2.7767`** / `$7.00` cap · Cumulative Experiment 3 cost **`$4.3555`** / `$15.00` cap  
> **Pre-Registered SHA-256 Lock:** Verified (`49c64f8` locked prior to Track B curation; `08ce14e` manifest/gold committed prior to live API calls)  
> **Blind Grading:** 100% of `60` defect reviews and `45` normal reviews inspected completely blind before unsealing `blind_key.sealed.json`.

---

## 1. Headline Result & Pre-Registered Product Decision

| Metric (`35` PRs · `105` calls) | `A` (Base) | `G` (Generic 16 Fixed) | `R` (Agent Contracts 16 Fixed) |
|---|---:|---:|---:|
| **Format Valid (`35` calls)** | `34/35` (`97.1%`) | `33/35` (`94.3%`) | `33/35` (`94.3%`) |
| **Truncations (`max_tokens=1800`) / Schema Errs** | `1` / `0` | `1` / `1` | **`0`** / `2` |
| **Defect PR Strict Gold Detection (`N = 20`)** | **`0/20 (0.0%)`** *(CI 0.0–16.1%)* | **`0/20 (0.0%)`** *(CI 0.0–16.1%)* | **`0/20 (0.0%)`** *(CI 0.0–16.1%)* |
| **Defect PR Exact Function Overlap** | `14/20` | `12/20` | `14/20` |
| **Normal PR Abstain Rate (`N = 15`)** | `4/15` (`26.7%`) | `4/15` (`26.7%`) | **`5/15` (`33.3%`)** |
| **Normal PR Warnings / Valid PR** | `1.27` (`19/15`) | `1.21` (`17/14`) | **`1.07`** (`15/14`) |
| **All-Calls Avg Cost / PR** | `$0.0278` | `$0.0259` | `$0.0257` |
| **Cold Cache-Write Avg Cost** | — | `$0.0262` (`1x`) | `$0.0283` (`2x`) |
| **Paired Non-Truncated Pure Warm Cost vs. `A`** | `$0.0267` (`n=30`) / `$0.0277` (`n=31`) | `$0.0249` (**`0.90×`**, `n=31`) | **`$0.0242`** (**`0.91×`**, `n=30`) |
| **Latency `p50 / p95`** | `15.1s / 33.2s` | `15.3s / 28.0s` | `13.9s / 29.5s` |

> **Cost Caveat (Cold vs. Warm vs. Native Skill):** The `0.91×` Pure Warm figure reflects direct Anthropic Messages API calls using explicit `cache_control: ephemeral` on a fixed 16-rule system prefix (`88,341` cache-read tokens vs. `5,354` cache-write tokens across `35` calls). Native Skill host environments (Claude Code / Cursor / Codex) control their own prompt placement and cache TTLs, so cold single-shot invocations pay the cache-write surcharge (`~$0.0283`) or full uncached input cost.

### Paired Exact Two-Sided McNemar Tests (`N = 20` Defect PRs)
- `R vs G`: `bothPass=0, onlyR=0, onlyG=0, bothFail=20, p = 1.000` (net **`+0`**)
- `R vs A`: `bothPass=0, onlyR=0, onlyA=0, bothFail=20, p = 1.000` (net **`+0`**)
- `G vs A`: `bothPass=0, onlyG=0, onlyA=0, bothFail=20, p = 1.000` (net **`+0`**)
- **Leave-One-Repo-Out Sensitivity:** Identical (`0%` across all 10 repositories; no single repo drives the conclusion).
- *(Transparency Note: 1 near-miss `P2-BLIND-056` — arm `A` on `tb-def-04` — spotted `_on_session_state` skipping `_maybe_end_run()` when `idle` arrives with `_result_received=False`, then retracted its own hang trace assuming a later result frame arrives; counted strictly as MISS.)*

### Pre-Registered Product Decision: **SUNSET Static Review-Mode Prompt Injection**
- Per [`protocol.md`](./protocol.md) §4 (*"No incremental value on Track B (`R <= G` and `R <= A`) → Sunset Review-mode investment"*), we **STOP** investing in static single-turn prompt-injection Review mode (no AST router, no Knowledge Graph, no auto-review hook, no Phase 3 test-gen expansion on top of a `0/20` detection baseline).
- Fixed-Prefix prompt caching (`0.91×` Pure Warm cost vs. Base) and `max_tokens=1800` (`0` truncations on `R`, `1.9%` overall) **completely solved the cost and truncation engineering problems** from Experiment 2 and Phase 1 — proving that the `0/20` ceiling is NOT a cost, caching, or truncation artifact, but a **fundamental limit of static single-turn PR diff review without multi-file code exploration or execution**.

---

## 2. Why Did ALL Three Arms Score `0 / 20` on Real `T0 → T1` Introducing PRs?

Visibility verification confirmed that **`18 / 20` (`90%`)** of Track B prompts contained all key symbols of the target defect (including all `3` `exact`-rule-coverage cases: `tb-def-06`, `tb-def-10`, `tb-def-15`). Forensic audit of all 60 blind reviews reveals **four disjoint structural bottlenecks (`8 + 5 + 5 + 2 = 20`)**:

1. **Diff-Salience Bias ("The New-Lines Trap", `8 / 20` cases: `tb-def-06, 07, 08, 10, 11, 13, 15, 17`):** When reviewing a real `T0 → T1` PR diff, LLMs (with or without `G`/`R`) fixate almost exclusively on the `+`/`-` diff lines and ignore unchanged sibling paths directly beside them.
   - Example (`tb-def-06`, `langgraph#10206`, **`exact` coverage by `AC-13`**): `T0 → T1` modified `_revive_lc2` (`lc == 2`). All 3 arms nitpicked `if args and kwargs:` inside `_revive_lc2` and completely missed the unchanged `lc == 1` allowlist bypass right above it in `_reviver`.
   - Example (`tb-def-08`, `dspy#11285`): `T0 → T1` fixed an `AttributeError` in `copy.deepcopy(new_overrides["usage_tracker"])`. Both `G` and `R` abstained praising the diff fix while missing that the deep-copied worker tracker is never merged back into the parent.
2. **Cross-File / Cross-Module Contract Gaps (`5 / 20` cases: `tb-def-02, 12, 14, 16, 19`):** Require inspecting callers, listener flags, or credential-parking logic in separate modules not present in a single-file diff.
3. **External Protocol & Runtime Semantics (`5 / 20` cases: `tb-def-03, 05, 09, 18, 20`):** `tb-def-03` (UTF-8 surrogates), `tb-def-05` (`--flag=value` dash parsing), `tb-def-09` (provider `response_format` vs `tools` conflict), `tb-def-18` (Gemini `usage_metadata` contradicting the code's own docstring), and `tb-def-20` (`CompatibilityCallToolResultSchema` vs `CallToolResultSchema`).
4. **Clipped Large Diffs (`2 / 20` cases: `tb-def-01, 04`):** Exceeded `14,000` diff chars (`stream_input` clipped in `tb-def-04`).

---

## 3. Normal PR Warning Fatigue (`15` Normal PRs Across `8` Repos)

- Even with explicit **Evidence-First Abstention** instructions, all three arms still flagged **`1.07–1.27` warnings per Normal PR** (abstaining on only `26.7%–33.3%` of ordinary feature/refactor PRs).
- Notably, `R` had the **highest clean abstention rate (`5/15 = 33.3%`)** and **lowest warning volume (`1.07` warnings/valid PR vs. `1.27` for `A` and `1.21` for `G`)**, showing that `Do not flag` + `Abstain if` slightly curbed noise — yet with `0/20` true-positive target recall on Defect PRs, **positive predictive value (PPV) for target defects was `0.0%`** (every warning on a typical PR would impose manual review cost with zero verified gain on real introducing defects).

---

## 4. Per-Repository Breakdown (`10` Defect Repos · `8` Normal Repos)

| Repository | Defect PRs | Normal PRs | Defect Hits (`A / G / R`) | Normal Warnings (`A / G / R`) |
|---|---:|---:|---:|---:|
| `anthropics/claude-agent-sdk-python` | 2 | 1 | `0 / 0 / 0` | `0 / 0 / 0` |
| `BerriAI/litellm` | 2 | 0 | `0 / 0 / 0` | `0 / 0 / 0` |
| `crewAIInc/crewAI` | 3 | 2 | `0 / 0 / 0` | `3 / 2 / 2` |
| `huggingface/smolagents` | 0 | 2 | `0 / 0 / 0` | `1 / 1 / 1` |
| `langchain-ai/langgraph` | 2 | 2 | `0 / 0 / 0` | `4 / 4 / 2` |
| `livekit/agents` | 0 | 2 | `0 / 0 / 0` | `0 / 0 / 0` |
| `modelcontextprotocol/python-sdk` | 1 | 0 | `0 / 0 / 0` | `0 / 0 / 0` |
| `modelcontextprotocol/typescript-sdk` | 1 | 1 | `0 / 0 / 0` | `2 / 2 / 2` |
| `openai/openai-agents-python` | 3 | 0 | `0 / 0 / 0` | `0 / 0 / 0` |
| `pydantic/pydantic-ai` | 2 | 2 | `0 / 0 / 0` | `2 / 3 / 4` |
| `stanfordnlp/dspy` | 3 | 3 | `0 / 0 / 0` | `7 / 5 / 4` |
| `vercel/ai` | 1 | 0 | `0 / 0 / 0` | `0 / 0 / 0` |
