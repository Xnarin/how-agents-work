# Phase 2 — Track B Independent Exploratory Evaluation Report (`track_b_v1`, Audited & Corrected)

> **Original Run:** `105/105 SETTLED` · `0 HELD_UNCERTAIN` · Stage cost **`$2.7767`** / `$7.00` cap · Cumulative Experiment 3 cost **`$4.3555`** / `$15.00` cap  
> **Pre-Registered SHA-256 Lock:** Verified (`49c64f8` locked prior to Track B curation; `08ce14e` manifest/gold committed prior to live calls)  
> **Product Decision:** **`SUNSET_STATIC_REVIEW_INJECTION`** (pre-registered gate met for stopping investment; **general scientific claims retracted/narrowed below after post-hoc audit**).

---

## 0. Post-Hoc Self-Audit & Errata (`2026-12-29`, Preserving Original Numbers)

An independent source-level audit of the cached `.patch`/`.code` files, prompts, and `results.jsonl` uncovered **material errors in the initial `a4eb180` report**. Original run numbers are preserved untouched; all erroneous claims are explicitly corrected below and backed by [`phase2_posthoc_audit.json`](./phase2_posthoc_audit.json).

| Initial Claim (`a4eb180`) | Direct Disk Verification (Corrected Fact) |
|---|---|
| All `20` defects were newly **introduced** by `intro_sha` | Direct diff audit found **`9` diff-confirmed introduced** *(not runtime T0/T1/T2 tested)*, **`7` pre-existing in `T0`** (`03, 06, 07, 09, 11, 13, 17` — `4` mislabeled `HIGH`), and **`4` indeterminate** (`01, 02, 14, 19`). |
| `8/20` "Diff-Salience" missed unchanged sibling code | **Retracted.** `tb-def-10` (`self._count += n`) and `tb-def-15` (`_message_text`) were on **newly added `+` lines**, while `06, 07, 11, 13, 17` already existed in `T0`. |
| `2/20` clipped diffs (`01, 04`) | **`4/20` diffs were truncated** at 14,000 chars (`patchTruncated === true` on `tb-def-01, 04, 14, 19`). |
| `18/20` key-symbol visibility | At least **`3` key symbols were absent** from rendered prompts (`tb-def-02` `CancelledError`, `tb-def-04` `stream_input`, `tb-def-19` `refresh_token`), plus every case passed **1 file only** without the protocol's 1-hop caller context. |
| "100% blind grading" (implied human review) | **Grader identity disclosure:** The initial `a4eb180` pass (9m 21s, `13:31–13:40 KST`) was performed by an **AI coding agent (non-human)**, deviating from `protocol.md`. No per-item JSON was saved originally (`PHASE2_V1_STRICT_BLIND_HITS = {}`), and `blind_key.sealed.json` sat in plaintext in the same run folder. All 60 item verdicts are now documented in [`phase2_posthoc_audit.json`](./phase2_posthoc_audit.json) explicitly marked **`post_hoc_unsealed_reconstruction`**. |
| `R = 0/20` strict detection | Each arm had **`1` unobservable invalid defect call** (`A`: `tb-def-19` `TRUNCATED_MAX_TOKENS`; `G`: `tb-def-09` schema error; `R`: `tb-def-10` schema error — an `exact`-coverage case — raw text not persisted). Actual observed valid totals: **`0/19` valid + `1` unobservable** per arm. |
| Only `1` near-miss (`P2-BLIND-056`) | **`2` boundary near-misses** require independent human adjudication: `P2-BLIND-056` (`A` on `tb-def-04`) AND **`P2-BLIND-051` (`G` on `tb-def-15`, finding `[1]`)**, which flagged non-`"text"` content parts producing `""` and passing `texts=[""]` to the guardrail. |
| Normal PR `PPV = 0.0%` | **Retracted.** Normal PR warnings (`19 / 17 / 15`) were only counted, never truth-verified. They measure unverified **`warning burden`**, NOT false-positive rate or overall PPV. |
| "Proves fundamental ceiling of static 1-turn review" | **Retracted (Floor Effect + Label Noise).** Only **`5/20`** cases (`05, 08, 10, 15, 20`) were both diff-introduced and unclipped/locally visible (`0/5` 95% CI upper bound = `43.4%`; `R` `0/4` valid upper bound = `49.0%`). Zero discordant pairs (`McNemar p=1.000`) provides no comparative power, and the prompt's abstain-unless-provable rule conflicted with Cross-File/External gold answers. |

### Calibrated Conclusion (Defensible Scope)
> In this static single-file setup, Base (`A`), Generic (`G`), and Agent Contract rules (`R`) all achieved `0` strict hits (`0/19` valid + `1` unobservable per arm), so investment in static single-turn prompt-injection review was stopped under the pre-registered decision rule. Because post-hoc audit exposed dataset label errors (`7` pre-existing `T0` bugs, `4` indeterminate/truncated diffs), floor effect across all arms, and missing cross-file context, **this run must NOT be cited as a general PR detection rate or as proof that domain knowledge is ineffective for code review.**

---

## 1. Original Run Metrics (`35` PRs · `105` calls · Preserved Unchanged)

| Metric (`35` PRs · `105` calls) | `A` (Base) | `G` (Generic 16 Fixed) | `R` (Agent Contracts 16 Fixed) |
|---|---:|---:|---:|
| **Format Valid (`35` calls)** | `34/35` (`97.1%`) | `33/35` (`94.3%`) | `33/35` (`94.3%`) |
| **Truncations (`max_tokens=1800`) / Schema Errs** | `1` / `0` | `1` / `1` | **`0`** / `2` |
| **Defect PR Strict Hits (All `N=20` / Valid `N=19`)** | `0/20` (`0/19` + `1` trunc) | `0/20` (`0/19` + `1` schema err) | `0/20` (`0/19` + `1` schema err) |
| **Fair Single-File Introduced Subset (`05,08,10,15,20`)** | `0/5` *(CI 0–43.4%)* | `0/5` *(CI 0–43.4%)* *(1 near-miss)* | `0/4` valid + `1` schema err *(CI 0–49.0%)* |
| **Defect PR Exact Function Overlap** | `14/20` | `12/20` | `14/20` |
| **Normal PR Abstain Rate (`N = 15`)** | `4/15` (`26.7%`) | `4/15` (`26.7%`) | `5/15` (`33.3%`) |
| **Normal PR Unverified Warning Burden / Valid PR** | `1.27` (`19/15`) | `1.21` (`17/14`) | `1.07` (`15/14`) |
| **All-Calls Avg Cost / PR** | `$0.0278` | `$0.0259` | `$0.0257` |
| **Cold Cache-Write Avg Cost** | — | `$0.0262` (`1x`) | `$0.0283` (`2x`) |
| **Paired Non-Truncated Pure Warm Cost vs. `A`** | `$0.0267` (`n=30`) / `$0.0277` (`n=31`) | `$0.0249` (`0.90×`, `n=31`) | `$0.0242` (`0.91×`, `n=30`) |
| **Latency `p50 / p95`** | `15.1s / 33.2s` | `15.3s / 28.0s` | `13.9s / 29.5s` |

> **Cost Caveat (Cold vs. Warm vs. Native Skill):** The `0.91×` Pure Warm figure reflects direct Anthropic Messages API calls using explicit `cache_control: ephemeral` on a fixed 16-rule system prefix (`88,341` cache-read vs. `5,354` cache-write tokens across `35` calls). Native Skill host environments control prompt placement and cache TTLs, so cold single-shot invocations pay the cache-write surcharge (`~$0.0283`) or uncached input cost.

### Floor Effect & Statistical Note
- Paired exact McNemar (`R vs G`, `R vs A`, `G vs A`): `discordant = 0, p = 1.000`. Because **all three arms scored 0**, `p = 1.000` reflects a **floor effect (zero comparative information)**, NOT statistical proof that the arms are equivalent.

---

## 2. Re-Audited Dataset Classification (`20` Track B Defect Cases)

- **Diff-Confirmed Introduced (static diff only, no T0/T1/T2 test execution):** `9/20` — of which `5` were unclipped & locally provable (`tb-def-05, 08, 10, 15, 20`) and `4` were clipped/cross-file/external (`tb-def-04, 12, 16, 18`).
- **Pre-Existing in `T0`:** `7/20` (`tb-def-03, 06, 07, 09, 11, 13, 17`; `4` were mislabeled `HIGH` confidence).
- **Indeterminate (truncated diff or cross-file missing):** `4/20` (`tb-def-01, 02, 14, 19`).
- **Truncated diffs (`>14,000` chars):** `4/20` (`tb-def-01, 04, 14, 19`).

| Case | Original Conf. | Post-Hoc Audit | Truncated | Missing Symbol | `+` Line Defect | Locally Provable |
|---|---|---|---|---|---|---|
| `tb-def-01` | `high` | `indeterminate` | **yes** | — | no | no |
| `tb-def-02` | `medium` | `indeterminate` | no | `CancelledError` | no | no |
| `tb-def-03` | `medium` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-04` | `high` | `confirmed_introduced_diff_only` | **yes** | `stream_input` | yes | no |
| `tb-def-05` | `medium` | `confirmed_introduced_diff_only` | no | — | yes | **yes** |
| `tb-def-06` | `high` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-07` | `high` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-08` | `high` | `confirmed_introduced_diff_only` | no | — | yes | **yes** |
| `tb-def-09` | `high` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-10` | `high` | `confirmed_introduced_diff_only` | no | — | yes | **yes** |
| `tb-def-11` | `high` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-12` | `high` | `confirmed_introduced_diff_only` | no | — | yes | no |
| `tb-def-13` | `medium` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-14` | `high` | `indeterminate` | **yes** | — | no | no |
| `tb-def-15` | `high` | `confirmed_introduced_diff_only` | no | — | yes | **yes** |
| `tb-def-16` | `high` | `confirmed_introduced_diff_only` | no | — | yes | no |
| `tb-def-17` | `medium` | `pre_existing_in_t0` | no | — | no | no |
| `tb-def-18` | `high` | `confirmed_introduced_diff_only` | no | — | yes | no |
| `tb-def-19` | `high` | `indeterminate` | **yes** | `refresh_token` | no | no |
| `tb-def-20` | `high` | `confirmed_introduced_diff_only` | no | — | yes | **yes** |

---

## 3. Per-Repository Breakdown (`10` Defect Repos · `8` Normal Repos · `12` Total)

| Repository | Defect PRs | Normal PRs | Defect Hits (`A / G / R`) | Unverified Normal Warnings (`A / G / R`) |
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
