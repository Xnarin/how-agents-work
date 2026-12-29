# Phase 1 — Track A Exploratory Diagnostic Report (`phase1_v1`)

> **Scope & Interpretation Guardrail:** Exploratory diagnostic on already-observed Experiment 2 Track A cases (`9` cases · `52` calls · `` `$1.2496` `` / `` `$2.00` `` SQLite cap · `52/52 SETTLED`, `0 HELD_UNCERTAIN`).  
> Results are **NOT** independent generalization proof and **NOT** a product stop/go gate — all adoption/sunset decisions remain deferred to **Phase 2 Track B** (`20` new Introducing PRs + `15` Normal PRs).

---

## 1. Stratified Detection Matrix (`A` vs. `G` vs. `R` vs. Verbatim `O`)

| Stratum | Case ID | Playbook Cov. | Context Mode | Verbatim `O` Rule | `A` (Base) | `G` (Generic 16) | `R` (Agent 16) | `O` (Oracle 1) |
|---|---|---|---|---|---|---|---|---|
| `exact_local` | `main-04` | `exact` | `original_slice` | `AC-07` | MISS (3) | MISS (3) | **`HIT`** (3) | **`HIT`** (1) |
| `exact_local` | `main-07` | `exact` | `original_slice` | `AC-04` | MISS (2) | MISS (2) | **`HIT`** (2) | **`HIT`** (1) |
| `partial_local` | `holdout-09` | `partial` | `original_slice` | `AC-08` | MISS (2) | MISS (2) | MISS (1) | **`HIT`** (1) |
| `partial_local` | `main-02` | `partial` | `original_slice` | `AC-16` | **`HIT`** (3) | **`HIT`** (3) | **`HIT`** (3) | **`HIT`** (2) |
| `partial_local` | `main-18` | `partial` | `original_slice` | `AC-03` | `TRUNC` | MISS (2) | MISS (2) | **`HIT`** (2) |
| `cross_slice_1hop` | `holdout-16` | `partial` | `original_slice` | `AC-15` | MISS (2) | MISS (2) | MISS (2) | MISS (2) |
| `cross_slice_1hop` | `holdout-16` | `partial` | `augmented_1hop` | `AC-15` | `TRUNC` | `TRUNC` | MISS (2) | MISS (2) |
| `cross_slice_1hop` | `holdout-20` | `exact` | `original_slice` | `AC-14` | `TRUNC` | `TRUNC` | `TRUNC` | `TRUNC` |
| `cross_slice_1hop` | `holdout-20` | `exact` | `augmented_1hop` | `AC-14` | `TRUNC` | `TRUNC` | `TRUNC` | `TRUNC` |
| `cross_slice_1hop` | `main-14` | `partial` | `original_slice` | `AC-02` | MISS (2) | MISS (2) | MISS (2) | `ABST` (0) |
| `cross_slice_1hop` | `main-14` | `partial` | `augmented_1hop` | `AC-02` | `TRUNC` | `TRUNC` | MISS (2) | `ABST` (0) |
| `cross_slice_1hop` | `main-19` | `exact` | `original_slice` | `AC-13` | `TRUNC` | `TRUNC` | `TRUNC` | **`HIT`** (2) |
| `cross_slice_1hop` | `main-19` | `exact` | `augmented_1hop` | `AC-13` | MISS (2) | `TRUNC` | `TRUNC` | `TRUNC` |

### Stratum Totals (Blind-Graded Before Unsealing)

| Stratum (Calls / Arm) | `A` (Base) | `G` (Generic 16) | `R` (Agent 16) | `O` (Verbatim 1) | Diagnostic Reading |
|---|---:|---:|---:|---:|---|
| **1. Exact + Local** (`2` cases) | `0/2` | `0/2` | **`2/2`** | **`2/2`** | Both `R` and `O` caught `main-04` (`AC-07`) and `main-07` (`AC-04`), while `A` and `G` scored `0/2`. |
| **2. Partial + Local** (`3` cases, Track A adapted) | `1/3` *(1 trunc)* | `1/3` | `1/3` | **`3/3`** | `O` caught `main-18` & `holdout-09` while `R` missed both — exploratory signal consistent with (not proof of) rule interference. |
| **3a. Cross-Slice Original** (`4` cases) | `0/4` *(2 trunc)* | `0/4` *(2 trunc)* | `0/4` *(2 trunc)* | `1/4` *(1 trunc, 1 abst)* | `O` caught `main-19` (`AC-13`) and abstained on `main-14` (`AC-02`); `50%` truncated at `max_tokens=1000`. |
| **3b. Cross-Slice 1-Hop** (`4` cases, identical input across arms) | `0/4` *(3 trunc)* | `0/4` *(4 trunc)* | `0/4` *(2 trunc)* | `0/4` *(2 trunc, 1 abst)* | **Inconclusive for 1-hop delta:** `11/16 (68.8%)` calls truncated at `max_tokens=1000`. |

---

## 2. Real Measured Cost & Prompt-Caching Breakdown (Separated: All vs. Cold vs. Pure Warm Non-Truncated)

| Arm | Calls | Valid / Trunc | All-Calls Avg *(mixes cold + trunc)* | Valid-Only Avg | Cold Write Call | Pure Warm Valid Avg *(cache_read > 0 & non-trunc)* | Cache Writes | Cache Reads |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`A`** | 13 | 7 / 6 | `$0.0251` | `$0.0207` (7x) | — | — | 0 | **0** |
| **`G`** | 13 | 7 / 6 | `$0.0251` | `$0.0178` (7x) | `$0.0337` (1x) | `$0.0178` (7x) | 2,591 | **31,092** |
| **`R`** | 13 | 9 / 4 | `$0.0243` | `$0.0194` (9x) | `$0.0270` (1x) | `$0.0184` (8x) | 2,615 | **31,380** |
| **`O`** | 13 | 10 / 3 | `$0.0216` | `$0.0168` (10x) | — | — | 0 | **0** |

- **Why All-Calls Average (`0.97×`) Must Be Separated:** The raw all-calls average (`R = $0.0243` vs. `A = $0.0251`) mixes the 1st Cold cache-write call AND asymmetric output truncations (`A` had `6` truncated calls paying max `1,000` output tokens vs. `R`'s `4`).
- **Matched Non-Truncated Pure-Warm Comparison (same `(case, context)` subset where both arms completed validly and prefix hit cache):**
  - `R` vs. `A` (`n = 6` matched valid warm calls: `main-02::original_slice, holdout-09::original_slice, main-14::original_slice, main-07::original_slice, holdout-16::original_slice, main-04::original_slice`): **`R = $0.0173` vs. `A = $0.0180` (`0.96×`)**.
  - `G` vs. `A` (`n = 6` matched valid warm calls: `main-02::original_slice, holdout-09::original_slice, main-14::original_slice, main-07::original_slice, holdout-16::original_slice, main-04::original_slice`): **`G = $0.0177` vs. `A = $0.0180` (`0.98×`)**.
- **Cold & Native Caveats:** On an isolated Cold single call (no prior cache), `R`'s `2,615`-token prefix adds ~`` `$0.0078` `` (standard input) or ~`` `$0.0098` `` (cache write); in Native installed Skills, the host client controls prompt placement and cache reuse.

---

## 3. Three Actionable Engineering Findings Caught BEFORE Phase 2 (`$7.00`)

1. **Critical Output-Budget Truncation Bug (`19/52 = 36.5%` hit `max_tokens = 1000`):**
   - Expanding the JSON schema to 7 detailed fields (`evidence`, `root_cause`, `failure_sequence`, `minimal_regression_test`) caused `8/8` (`holdout-20`), `6/8` (`main-19`), and `5` other calls to exceed `1,000` output tokens — which also prevented Stratum 3 from cleanly measuring the 1-hop context delta (`18/32` truncated).
   - **Fix before Phase 2:** Raise `MAX_V3_OUTPUT_TOKENS` to **`1,800`** and tighten per-field limit to `<= 25 words`, verified via an isolated 3-case truncation smoke check before freezing Phase 2.
2. **Exploratory Signal Consistent with Rule-Interference Hypothesis (`O = 3/3` vs. `R = 1/3` on Partial + Local):**
   - On `Exact + Local` (`main-04`, `main-07`), `R` matched `O` (`2/2`) while `A` and `G` both scored `0/2` — showing the model can apply distilled English agent contract rules in this diagnostic.
   - On `Partial + Local`, `O` caught `main-18` (`AC-03`) and `holdout-09` (`AC-08`) while `R` (containing the exact same verbatim rules alongside 15 others) missed both. This is an **exploratory signal consistent with a rule-interference hypothesis, NOT causal proof** (given small `N` and alternative factors such as prompt focus and competing plausible concerns).
3. **Blind Export Hygiene Fix (`abstain_reason` Rule-ID Leakage):**
   - On `main-14`, `O` honestly abstained (`findings: []`) twice when downstream dispatch evidence was absent, showing the `Abstain if` clause functions — but its `abstain_reason` echoed `AC-02`. `exportPhase1BlindPack` now strips `[AC-xx]`/`[GC-xx]` and arm markers from `abstain_reason` as well as `findings` (locked by unit test).
