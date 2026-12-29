# Phase 4A — Build-Time Implementation Guard Pilot Report (`pilot_v1`)

> **Decision:** `NO_GO_PILOT_STOP`  
> **Model / Backend:** `claude-sonnet-4-6` · `backend: api` (SQLite budget-enforced, hard cap `$2.00`)  
> **Sandbox Isolation:** `docker` (`osNetworkIsolated=true`, `explicitUnsafeOverride=false`)  
> **Lock & Relock Disclosure:** S (skill_agent_build.md), skill_provenance.json, protocol.md, and prompt_templates.mjs remained byte-identical to initial pre-task lock 06d4162. G (skill_generic_control.md) v2 was redesigned and relocked AFTER T1-T5 task authoring (prior to any live API calls) to replace a v1 control that paraphrased S agent-runtime contracts. (Initial lock preserved at `evals/build_v1/skill_lock_v1_06d4162.json`.)

## Headline Results

| Arm | Task PASS | Raw Total Cost (USD) |
|---|---:|---:|
| `A` (Base) | `2/5` | `$0.089118` |
| `G` (Generic v2 — relocked post-task-authoring) | `1/5` | `$0.100211` |
| `S` (Agent Build — frozen at `06d4162` pre-task) | `2/5` | `$0.112965` |

- **Unrounded Cost Bound Check (`rawCostS <= 1.5 * rawCostA`):** `true` (display ratio: `1.2676×`)
- S pass count 2/5 < 4/5
- S - A = 0 < +2
- S - G = 1 < +2
