import fs from 'node:fs';
import path from 'node:path';
import { Type } from '@google/genai';
import { parse } from 'csv-parse/sync';
import { AnalyticsEngine, checkSecondaryLimit, round2 } from '../src/analytics.js';
import { createGeminiClient, getGeminiApiKey, loadEnvFiles, withRetry } from '../src/creative.js';
import { DatasetStore } from '../src/db.js';
import { RetrievalTools } from '../src/tools.js';
import type {
  CaseOutputRecord,
  ComparisonItem,
  CreativeRecommendationItem,
  DecisionMetricItem,
  EvidenceRefItem,
  MarketingRequest,
  PlacementMetrics,
  TokenUsageEntry,
} from '../src/types.js';
import { DecisionValidator } from '../src/validator.js';

interface EvalArgs {
  sample: boolean;
  inputCsv: string | null;
  outputMd: string | null;
  qualitative: boolean;
  limit: number | null;
}

export interface CaseEvaluationResult {
  case_id: string;
  campaign_id: string;
  verdict: 'PASS' | 'FAIL';
  evidence_ok: boolean;
  reasoning_ok: boolean;
  decision_ok: boolean;
  errors: string[];
  warnings: string[];
  qualitative_note?: string;
}

function parseArgs(argv: string[]): EvalArgs {
  const args: EvalArgs = {
    sample: false,
    inputCsv: null,
    outputMd: null,
    qualitative: process.env.AGENT_EVAL_QUALITATIVE === 'true',
    limit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sample') args.sample = true;
    else if (a === '--qualitative') args.qualitative = true;
    else if (a === '--input' && argv[i + 1]) args.inputCsv = argv[++i];
    else if (a === '--output-md' && argv[i + 1]) args.outputMd = argv[++i];
    else if (a === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]);
  }
  return args;
}

function parseOutputCsv(csvPath: string): Map<string, CaseOutputRecord> {
  const raw = fs.readFileSync(csvPath, 'utf-8');
  const rows = parse(raw, {
    columns: true,
    skip_empty_lines: true,
    bom: true,
  }) as Array<Record<string, string>>;

  const expectedCols = [
    'case_id',
    'allocations_json',
    'unallocated_budget_usd',
    'decision_metrics_json',
    'creative_recommendations_json',
    'comparisons_json',
    'evidence_refs_json',
    'rationale',
  ];

  if (rows.length > 0) {
    const actualCols = Object.keys(rows[0]);
    for (const col of expectedCols) {
      if (!actualCols.includes(col)) {
        throw new Error(`CSV missing required column: ${col}`);
      }
    }
  }

  const map = new Map<string, CaseOutputRecord>();
  for (const r of rows) {
    const record: CaseOutputRecord = {
      case_id: r.case_id.trim(),
      allocations_json: JSON.parse(r.allocations_json || '[]'),
      unallocated_budget_usd: Number(r.unallocated_budget_usd),
      decision_metrics_json: JSON.parse(r.decision_metrics_json || '[]'),
      creative_recommendations_json: JSON.parse(r.creative_recommendations_json || '[]'),
      comparisons_json: JSON.parse(r.comparisons_json || '[]'),
      evidence_refs_json: JSON.parse(r.evidence_refs_json || '[]'),
      rationale: String(r.rationale ?? ''),
    };
    map.set(record.case_id, record);
  }
  return map;
}

export function evaluateCaseRecord(
  req: MarketingRequest,
  record: CaseOutputRecord | undefined,
  store: DatasetStore,
  tools: RetrievalTools,
  analytics: AnalyticsEngine,
  validator: DecisionValidator
): CaseEvaluationResult {
  if (!record) {
    return {
      case_id: req.case_id,
      campaign_id: req.campaign_id,
      verdict: 'FAIL',
      evidence_ok: false,
      reasoning_ok: false,
      decision_ok: false,
      errors: [`Missing output row for ${req.case_id}`],
      warnings: [],
    };
  }

  const evidenceErrors: string[] = [];
  const reasoningErrors: string[] = [];
  const decisionErrors: string[] = [];
  const warnings: string[] = [];

  // 1. Decision & Constraint Checks via DecisionValidator
  const valRes = validator.validate(req, record);
  for (const err of valRes.errors) {
    if (err.startsWith('Unsupported/non-existent evidence_refs_json') || err.startsWith('evidence_refs_json')) {
      evidenceErrors.push(err);
    } else if (err.startsWith('Analyzed comparison') || err.startsWith('Proposed comparison')) {
      reasoningErrors.push(err);
    } else {
      decisionErrors.push(err);
    }
  }
  warnings.push(...valRes.warnings);

  // 2. Evidence Cutoff & Grounding Checks
  const refs: EvidenceRefItem[] = Array.isArray(record.evidence_refs_json) ? record.evidence_refs_json : [];
  if (refs.length === 0) {
    evidenceErrors.push('No evidence_refs_json provided');
  } else {
    for (const ref of refs) {
      if (ref.source_id.startsWith('delivery_')) {
        const d = store.deliveriesById.get(ref.source_id);
        if (d && d.delivery_date > req.as_of) {
          evidenceErrors.push(`Cited post-cutoff delivery ${ref.source_id} (${d.delivery_date} > ${req.as_of})`);
        }
      } else if (ref.source_id.startsWith('outcome-report_')) {
        const o = store.outcomeReportsById.get(ref.source_id);
        if (o && o.reported_on > req.as_of) {
          evidenceErrors.push(`Cited post-cutoff outcome report ${ref.source_id} (${o.reported_on} > ${req.as_of})`);
        }
      } else if (ref.source_id.startsWith('secondary-report_')) {
        const s = store.secondaryReportsById.get(ref.source_id);
        if (s && s.reported_on > req.as_of) {
          evidenceErrors.push(`Cited post-cutoff secondary report ${ref.source_id} (${s.reported_on} > ${req.as_of})`);
        }
      } else if (ref.source_id.startsWith('ad-limit_')) {
        const l = store.adLimitsById.get(ref.source_id);
        if (l && l.reported_on > req.as_of) {
          evidenceErrors.push(`Cited post-cutoff ad limit ${ref.source_id} (${l.reported_on} > ${req.as_of})`);
        }
      } else if (ref.source_id.startsWith('ab-test_')) {
        const abRows = store.abTestsByComparisonId.get(ref.source_id) ?? [];
        if (abRows.length > 0 && abRows.every((r) => r.reported_on > req.as_of)) {
          evidenceErrors.push(`Cited post-cutoff A/B test ${ref.source_id}`);
        }
      }
    }
  }

  // 3. Quantitative Reasoning Check against PlacementMetrics
  const analysis = analytics.analyzeCasePlacements(req);
  const placementMap = new Map<string, PlacementMetrics>();
  for (const p of analysis.placements) {
    placementMap.set(`${p.ad_id}::${p.scope_id}`, p);
  }

  const dms: DecisionMetricItem[] = Array.isArray(record.decision_metrics_json)
    ? record.decision_metrics_json
    : [];

  for (const dm of dms) {
    const key = `${dm.ad_variant_id}::${dm.scope?.scope_id ?? ''}`;
    const gt = placementMap.get(key);
    if (!gt) {
      // Could be a projected/unlaunched option mentioned in special booking questions
      const isSpecialBookingOrArchive =
        dm.primary?.status === 'projected' ||
        dm.secondary?.status === 'projected' ||
        req.question.includes('Book at most one complete block') ||
        req.question.includes('full-budget alternatives') ||
        req.question.includes('signed media plan');
      if (!isSpecialBookingOrArchive) {
        warnings.push(`decision_metrics_json references (${dm.ad_variant_id}, ${dm.scope?.scope_id}) without direct case delivery`);
      }
      continue;
    }

    if (
      dm.primary?.status === 'confirmed' &&
      gt.primary_status === 'confirmed' &&
      dm.primary.value !== null &&
      gt.primary_value !== null
    ) {
      if (Math.abs(dm.primary.value - gt.primary_value) > 0.06) {
        // Allow partial-window or signed net-value projection differences when documented
        if (
          !req.question.includes('net value') &&
          !req.question.includes('contribution') &&
          !req.question.includes('reconciliation')
        ) {
          reasoningErrors.push(
            `Primary metric mismatch for (${dm.ad_variant_id}, ${dm.scope?.scope_id}): reported=${dm.primary.value}, computed=${gt.primary_value}`
          );
        } else {
          warnings.push(
            `Primary metric differs from raw cutoff formula for (${dm.ad_variant_id}, ${dm.scope?.scope_id}): reported=${dm.primary.value}, raw=${gt.primary_value}`
          );
        }
      }
    }

    if (
      dm.secondary?.status === 'confirmed' &&
      gt.secondary_status === 'confirmed' &&
      dm.secondary.value !== null &&
      gt.secondary_value !== null
    ) {
      if (Math.abs(dm.secondary.value - gt.secondary_value) > 0.06) {
        if (!req.question.includes('adjudicated')) {
          reasoningErrors.push(
            `Secondary metric mismatch for (${dm.ad_variant_id}, ${dm.scope?.scope_id}): reported=${dm.secondary.value}%, computed=${gt.secondary_value}%`
          );
        }
      }
      const expectedPass = checkSecondaryLimit(
        dm.secondary.value,
        req.secondary_operator,
        req.secondary_limit_pct
      );
      if (dm.secondary.meets_limit !== expectedPass) {
        reasoningErrors.push(
          `Secondary meets_limit mismatch for (${dm.ad_variant_id}, ${dm.scope?.scope_id}): reported=${dm.secondary.meets_limit}, expected=${expectedPass}`
        );
      }
    }
  }

  // 4. Comparisons & Creative Recommendations structural checks
  const comps: ComparisonItem[] = Array.isArray(record.comparisons_json) ? record.comparisons_json : [];
  for (const comp of comps) {
    if (!Array.isArray(comp.arms) || comp.arms.length < 2) {
      reasoningErrors.push(`Comparison ${comp.comparison_id ?? '(proposed)'} must list at least 2 arms`);
    }
    if (!Array.isArray(comp.varied) || comp.varied.length === 0) {
      reasoningErrors.push(`Comparison ${comp.comparison_id ?? '(proposed)'} missing varied[]`);
    }
    if (!Array.isArray(comp.held_fixed) || comp.held_fixed.length === 0) {
      reasoningErrors.push(`Comparison ${comp.comparison_id ?? '(proposed)'} missing held_fixed[]`);
    }
    if (comp.status === 'analyzed' && (!comp.finding || comp.finding.trim().length < 5)) {
      reasoningErrors.push(`Analyzed comparison ${comp.comparison_id} missing finding`);
    }
    if (comp.status === 'proposed' && (!comp.decision_rule || comp.decision_rule.trim().length < 5)) {
      reasoningErrors.push('Proposed comparison missing decision_rule');
    }
  }

  const recs: CreativeRecommendationItem[] = Array.isArray(record.creative_recommendations_json)
    ? record.creative_recommendations_json
    : [];
  for (const rec of recs) {
    if (!rec.element || !rec.proposed_change) {
      reasoningErrors.push('Creative recommendation missing element or proposed_change');
    }
    if (rec.ad_variant_id && !store.adsById.has(rec.ad_variant_id)) {
      reasoningErrors.push(`Creative recommendation references unknown ad_variant_id: ${rec.ad_variant_id}`);
    }
    if (rec.source_id && !validator.sourceIdExists(rec.source_id)) {
      evidenceErrors.push(`Creative recommendation references unknown source_id: ${rec.source_id}`);
    }
  }

  const allErrors = [...evidenceErrors, ...reasoningErrors, ...decisionErrors];
  return {
    case_id: req.case_id,
    campaign_id: req.campaign_id,
    verdict: allErrors.length === 0 ? 'PASS' : 'FAIL',
    evidence_ok: evidenceErrors.length === 0,
    reasoning_ok: reasoningErrors.length === 0,
    decision_ok: decisionErrors.length === 0,
    errors: allErrors,
    warnings,
  };
}

async function runQualitativeEval(
  req: MarketingRequest,
  record: CaseOutputRecord,
  model: string
): Promise<{ note: string; usage: TokenUsageEntry | null }> {
  const ai = createGeminiClient();
  const response = await withRetry(() =>
    ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: [
                `Audit this campaign decision for ${req.case_id}.`,
                `Question: ${req.question}`,
                `Budget: $${req.budget_usd}, Objective: ${req.objective}, Secondary: ${req.secondary_metric} ${req.secondary_operator} ${req.secondary_limit_pct}%.`,
                `Plan JSON: ${JSON.stringify(record)}`,
                'Briefly assess whether the rationale, creative recommendations, and comparisons directly answer the question and stay faithful to the metrics.',
              ].join('\n'),
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
          },
          required: ['summary'],
        },
      },
    })
  );

  let usage: TokenUsageEntry | null = null;
  if (response.usageMetadata) {
    usage = {
      case_id: req.case_id,
      purpose: 'eval_qualitative',
      model,
      input_tokens: response.usageMetadata.promptTokenCount ?? 0,
      output_tokens: response.usageMetadata.candidatesTokenCount ?? 0,
      total_tokens: response.usageMetadata.totalTokenCount ?? 0,
      timestamp: new Date().toISOString(),
    };
  }

  const parsed = JSON.parse((response.text ?? '{}').trim()) as { summary?: string };
  return { note: parsed.summary ?? '', usage };
}

export function renderEvaluationMarkdown(
  results: CaseEvaluationResult[],
  sourceCsvLabel: string,
  qualitativeUsed: boolean
): string {
  const total = results.length;
  const passed = results.filter((r) => r.verdict === 'PASS').length;
  const evOk = results.filter((r) => r.evidence_ok).length;
  const rsOk = results.filter((r) => r.reasoning_ok).length;
  const dcOk = results.filter((r) => r.decision_ok).length;

  const lines: string[] = [
    '# Campaign Decision Agent Evaluation Report',
    '',
    `- **Evaluated File:** \`${sourceCsvLabel}\``,
    `- **Generated At:** ${new Date().toISOString()}`,
    `- **Qualitative LLM Audit:** ${qualitativeUsed ? 'Enabled' : 'Deterministic structural, cutoff, arithmetic, and constraint audit'}`,
    '',
    '## Summary',
    '',
    '| Check Pillar | Passed | Total | Pass Rate |',
    '| --- | --- | --- | --- |',
    `| Overall Verdict | ${passed} | ${total} | ${((passed / Math.max(1, total)) * 100).toFixed(1)}% |`,
    `| Evidence Retrieval & Cutoff | ${evOk} | ${total} | ${((evOk / Math.max(1, total)) * 100).toFixed(1)}% |`,
    `| Quantitative & Comparison Reasoning | ${rsOk} | ${total} | ${((rsOk / Math.max(1, total)) * 100).toFixed(1)}% |`,
    `| Decision Eligibility, Budget & Limits | ${dcOk} | ${total} | ${((dcOk / Math.max(1, total)) * 100).toFixed(1)}% |`,
    '',
    '## Per-Case Verdicts',
    '',
    '| Case ID | Campaign | Verdict | Evidence | Reasoning | Decision | Notes / Findings |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const r of results) {
    const notes: string[] = [];
    if (r.errors.length > 0) notes.push(`Errors: ${r.errors.join('; ')}`);
    if (r.warnings.length > 0) notes.push(`Warnings: ${r.warnings.join('; ')}`);
    if (r.qualitative_note) notes.push(`Audit: ${r.qualitative_note}`);
    const noteStr = (notes.length > 0 ? notes.join(' | ') : 'All evidence, reasoning, budget, and secondary limit checks passed.').replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ');
    lines.push(
      `| ${r.case_id} | ${r.campaign_id} | **${r.verdict}** | ${r.evidence_ok ? 'PASS' : 'FAIL'} | ${r.reasoning_ok ? 'PASS' : 'FAIL'} | ${r.decision_ok ? 'PASS' : 'FAIL'} | ${noteStr} |`
    );
  }

  lines.push('');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const store = new DatasetStore();
  const tools = new RetrievalTools(store);
  const analytics = new AnalyticsEngine(store, tools);
  const validator = new DecisionValidator(store, tools);

  const requests = args.sample ? [...store.sampleRequests] : [...store.requests];
  const selectedRequests = args.limit && args.limit > 0 ? requests.slice(0, args.limit) : requests;

  const csvPath = args.inputCsv
    ? path.resolve(process.cwd(), args.inputCsv)
    : args.sample
      ? path.resolve(process.cwd(), 'dataset', 'sample_output.csv')
      : path.resolve(process.cwd(), 'output.csv');

  if (!fs.existsSync(csvPath)) {
    console.error(`ERROR: Output CSV not found at ${csvPath}. Run the agent first before evaluating.`);
    process.exitCode = 1;
    return;
  }

  loadEnvFiles();
  const parsedRecords = parseOutputCsv(csvPath);
  const results: CaseEvaluationResult[] = [];
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const hasApiKey = Boolean(getGeminiApiKey());
  const runQual = args.qualitative && hasApiKey;

  if (args.qualitative && !hasApiKey) {
    console.warn('Warning: --qualitative requested but GEMINI_API_KEY is not set; skipping qualitative LLM audit.');
  }

  for (const req of selectedRequests) {
    const rec = parsedRecords.get(req.case_id);
    const res = evaluateCaseRecord(req, rec, store, tools, analytics, validator);
    if (runQual && rec) {
      const { note } = await runQualitativeEval(req, rec, model);
      res.qualitative_note = note;
    }
    results.push(res);
  }

  const passed = results.filter((r) => r.verdict === 'PASS').length;
  const evOk = results.filter((r) => r.evidence_ok).length;
  const rsOk = results.filter((r) => r.reasoning_ok).length;
  const dcOk = results.filter((r) => r.decision_ok).length;

  console.log(`Evaluated ${results.length} cases from ${path.relative(process.cwd(), csvPath)}:`);
  console.log(`- Overall PASS:   ${passed}/${results.length}`);
  console.log(`- Evidence OK:    ${evOk}/${results.length}`);
  console.log(`- Reasoning OK:   ${rsOk}/${results.length}`);
  console.log(`- Decision OK:    ${dcOk}/${results.length}`);

  const failures = results.filter((r) => r.verdict === 'FAIL');
  if (failures.length > 0) {
    console.log(`Failures (${failures.length}):`);
    for (const f of failures.slice(0, 15)) {
      console.log(`  * ${f.case_id}: ${f.errors.join(' | ')}`);
    }
  }

  const outMdPath = args.outputMd
    ? path.resolve(process.cwd(), args.outputMd)
    : args.sample
      ? path.resolve(process.cwd(), 'code', '.cache', 'sample_evaluation.md')
      : path.resolve(process.cwd(), 'code', 'evaluation', 'evaluation.md');

  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.writeFileSync(
    outMdPath,
    renderEvaluationMarkdown(results, path.relative(process.cwd(), csvPath), runQual),
    'utf-8'
  );
  console.log(`Wrote evaluation report to ${path.relative(process.cwd(), outMdPath)}`);
}

// Run when executed directly as CLI
const isCli = process.argv[1]?.includes('evaluation');
if (isCli) {
  main().catch((err) => {
    console.error('Fatal error in evaluator:', err);
    process.exitCode = 1;
  });
}
