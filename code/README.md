# Campaign Decision Agent & Evaluator (`Are the Campaigns Working?`)

Evidence-driven, multimodal TypeScript/Node.js campaign budget allocation agent and automated evaluator for the HackerRank Orchestrate December 2026 challenge.

## Architecture

- **`code/src/db.ts`** (`DatasetStore`): Uses Node.js 22 built-in `node:sqlite` (`DatabaseSync`, read-only) to load all 8 SQLite databases (`ads.sqlite`, `case_scopes.sqlite`, `delivery_report.sqlite`, `outcome_reports.sqlite`, `secondary_reports.sqlite`, `ad_limits.sqlite`, `ab_tests.sqlite`, `video_segment_metrics.sqlite`), dynamically maps all 30 campaign briefs in `dataset/campaign_briefs/*.md` via `campaign_XX` identifiers, and parses `marketing_requests.csv`, `sample_marketing_requests.csv`, and `sample_output.csv`. Handles newline-delimited carousel `media_path` lists cleanly.
- **`code/src/tools.ts`** (`RetrievalTools`): Implements structured, `as_of`-cutoff-filtered retrieval functions: `get_campaign_brief`, `get_case_scopes`, `get_ad_performance`, `get_delivery_by_id`, `get_outcome_reports` (retaining both latest reconciled snapshot and full visible snapshot history), `get_secondary_reports`, `get_ad_spending_limits` (`reported_on <= as_of` and `effective_on <= as_of`), `get_completed_ab_tests`, `get_video_segments`, `get_peer_performance`, and `get_campaign_ads`.
- **`code/src/analytics.ts`** (`AnalyticsEngine`): Computes confirmed vs. pending primary and secondary metrics, detects multi-metric secondary safeguards, checks `effective_cap_usd`, analyzes multi-delivery A/B test arms (preserving `assignment_method` pooling caveats and `changed_element` vs. `held_fixed` isolation checks), and suggests a conservative baseline allocation.
- **`code/src/creative.ts`** (`CreativeInspector`): Multimodal creative auditor using `@google/genai` with SHA-256 content-addressed caching (`code/.cache/creative_cache.json`). Supports single images (`inlineData`), multi-frame carousels, and `.mp4` videos via Gemini Files API upload, processing poll, URI attachment, and remote file cleanup.
- **`code/src/validator.ts`** (`DecisionValidator`): Deterministic constraint verifier checking budget reconciliation (`allocations + unallocated == budget_usd`), scope eligibility, campaign ad ownership, scope `max_spend_usd`, effective `ad_limits.max_spend_usd`, shared-ad caps, settled outcomes and secondary limits, `source_id` existence, and A/B test ID validity.
- **`code/src/agent.ts`** (`CampaignAgent`): Orchestrates evidence gathering, selective multimodal inspection, strict JSON schema Gemini reasoning (`GEMINI_MODEL`, default `gemini-4-hydrogen`), validation-repair retries (up to 2), controlled concurrency (`AGENT_CONCURRENCY`), checkpoint/resume (`code/.cache/checkpoint.jsonl`), and per-case JSON traces (`code/evaluation/traces/<case_id>.json`).
- **`code/evaluation/main.ts`**: Automated evaluator verifying all 3 challenge pillars (**Evidence**, **Reasoning**, **Decision**) per `case_id` plus optional qualitative Gemini audit (`--qualitative`), writing `code/evaluation/evaluation.md`.
- **`code/scripts/package.ts`**: Builds clean `code.zip` excluding `node_modules/`, `dataset/`, `.cache/`, secrets, and build artifacts.

## Prerequisites & Setup

1. **Node.js 22+** (required for built-in `node:sqlite`).
2. **Install dependencies**:
   ```bash
   npm install
   ```
3. **Configure environment secret**:
   Set `GEMINI_API_KEY` in AI Studio **Settings > Secrets** or your shell environment (never commit or package secrets):
   ```bash
   export GEMINI_API_KEY="your-api-key"
   export GEMINI_MODEL="gemini-4-hydrogen"   # optional override
   ```

## Commands

### 1. Dry-Run Data & Retrieval Verification (No API Key Required)
Verify all 500 scored requests, brief mappings, cutoff filters, A/B linking, and baseline validation:
```bash
npm run agent -- --dry-run
```

### 2. Calibrate Evaluator Against Worked Samples
Verify all 37 sample plans in `dataset/sample_output.csv`:
```bash
npm run evaluate:sample
```

### 3. Run the Full 500-Case Agent -> `output.csv`
Produces `output.csv` at repository root, per-case traces in `code/evaluation/traces/`, and `code/evaluation/usage_report.md`:
```bash
npm run agent
```
Useful flags:
- `--sample` — run on the 37 sample requests (`code/.cache/sample_output_generated.csv`)
- `--limit 10` — test on first 10 cases (`code/.cache/partial_output.csv`)
- `--case case_101` — inspect/run a single case
- `--resume` — resume an interrupted batch from `code/.cache/checkpoint.jsonl`
- `--concurrency 4` — adjust parallel Gemini requests

### 4. Evaluate `output.csv` -> `code/evaluation/evaluation.md`
```bash
npm run evaluate
# Optional qualitative Gemini audit:
npm run evaluate -- --qualitative
```

### 5. Build Submission ZIP (`code.zip`)
```bash
npm run package
```

## How Comparisons, Evaluation, Cost & Nondeterminism Are Handled

- **A/B Comparisons**: Completed comparisons visible by `as_of` are retrieved with all constituent deliveries, outcome reports, secondary reports, `assignment_method`, `changed_element`, and `held_fixed`. Arms are pooled only when `assignment_method` supports valid pooling; confounded multi-element changes are explicitly distinguished from isolated single-element edits. Proposed follow-up tests include `decision_rule` and exact budget/deadline feasibility (`estimated_cost_usd`, `available_for_test_usd`, `fits_budget`, `fits_deadline`) whenever the request provides test pricing or settlement dates.
- **Evaluator**: Every case in `output.csv` is audited on (1) **Evidence** (`source_id` existence and `as_of` cutoff compliance), (2) **Reasoning** (placement metric arithmetic, secondary limit pass/fail consistency, A/B test structure, creative citation validity), and (3) **Decision** (eligibility, budget reconciliation, scope/ad/shared spend caps, settled metrics).
- **Cost & Reproducibility**: All creative inspections are SHA-256 cached in `code/.cache/creative_cache.json` so identical creatives across multiple cases are inspected only once (~221 unique catalog ads across 500 requests). Checkpointing in `code/.cache/checkpoint.jsonl` prevents duplicate API spend on retries. Because LLM outputs can vary slightly across runs, strict JSON schemas, deterministic metric pre-computation, and the post-generation validation-repair loop bound variance while keeping `usage_report.md` and `evaluation.md` grounded in the exact final run.
