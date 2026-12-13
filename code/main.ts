import fs from 'node:fs';
import path from 'node:path';
import { CampaignAgent, DEFAULT_GEMINI_MODEL } from './src/agent.js';
import { getGeminiApiKey, loadEnvFiles } from './src/creative.js';
import { writeOutputCsv } from './src/csvWriter.js';
import { DatasetStore } from './src/db.js';
import type { MarketingRequest, TokenUsageEntry } from './src/types.js';

interface CliArgs {
  sample: boolean;
  dryRun: boolean;
  resume: boolean;
  noMedia: boolean;
  limit: number | null;
  caseId: string | null;
  outputPath: string | null;
  model: string;
  concurrency: number;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    sample: false,
    dryRun: false,
    resume: false,
    noMedia: false,
    limit: null,
    caseId: null,
    outputPath: null,
    model: DEFAULT_GEMINI_MODEL,
    concurrency: Math.max(1, Number(process.env.AGENT_CONCURRENCY || 4)),
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sample') args.sample = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--resume') args.resume = true;
    else if (a === '--no-media') args.noMedia = true;
    else if (a === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]);
    else if (a === '--case' && argv[i + 1]) args.caseId = argv[++i];
    else if (a === '--output' && argv[i + 1]) args.outputPath = argv[++i];
    else if (a === '--model' && argv[i + 1]) args.model = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Number(argv[++i]));
  }
  return args;
}

export function generateUsageReportMarkdown(
  entries: TokenUsageEntry[],
  requestCount: number,
  runTimestamp: string,
  modelDefault: string
): string {
  const inputRatePer1M = Number(process.env.GEMINI_INPUT_COST_PER_1M || 0.15);
  const outputRatePer1M = Number(process.env.GEMINI_OUTPUT_COST_PER_1M || 0.6);

  const byModel = new Map<
    string,
    { calls: number; input: number; output: number; total: number; byPurpose: Map<string, number> }
  >();

  let totalCalls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalTokens = 0;

  for (const e of entries) {
    totalCalls++;
    totalInput += e.input_tokens;
    totalOutput += e.output_tokens;
    totalTokens += e.total_tokens;

    const m = byModel.get(e.model) ?? {
      calls: 0,
      input: 0,
      output: 0,
      total: 0,
      byPurpose: new Map<string, number>(),
    };
    m.calls++;
    m.input += e.input_tokens;
    m.output += e.output_tokens;
    m.total += e.total_tokens;
    m.byPurpose.set(e.purpose, (m.byPurpose.get(e.purpose) ?? 0) + 1);
    byModel.set(e.model, m);
  }

  const calcCost = (inp: number, out: number): number =>
    (inp / 1_000_000) * inputRatePer1M + (out / 1_000_000) * outputRatePer1M;

  const totalCostUsd = calcCost(totalInput, totalOutput);
  const safeReqCount = Math.max(1, requestCount);

  const lines: string[] = [
    '# Token Usage and Cost Analysis',
    '',
    `- **Run Timestamp:** ${runTimestamp}`,
    `- **Provider:** Google Gemini (\`@google/genai\`)`,
    `- **Default Model:** \`${modelDefault}\``,
    `- **Requests Processed:** ${requestCount}`,
    `- **Assumed Pricing Basis:** $${inputRatePer1M.toFixed(2)} / 1M input tokens, $${outputRatePer1M.toFixed(2)} / 1M output tokens (configurable via \`GEMINI_INPUT_COST_PER_1M\` / \`GEMINI_OUTPUT_COST_PER_1M\`)`,
    '',
    '## Overall Totals',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Total Model Calls | ${totalCalls.toLocaleString('en-US')} |`,
    `| Total Input Tokens | ${totalInput.toLocaleString('en-US')} |`,
    `| Total Output Tokens | ${totalOutput.toLocaleString('en-US')} |`,
    `| Total Tokens | ${totalTokens.toLocaleString('en-US')} |`,
    `| Average Tokens per Request | ${(totalTokens / safeReqCount).toFixed(2)} |`,
    `| Estimated Total Cost (USD) | $${totalCostUsd.toFixed(4)} |`,
    `| Estimated Cost per Request (USD) | $${(totalCostUsd / safeReqCount).toFixed(6)} |`,
    '',
    '## Per-Model Breakdown',
    '',
    '| Provider | Model | Calls | Input Tokens | Output Tokens | Total Tokens | Estimated Cost (USD) |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const [modelName, stats] of byModel.entries()) {
    const cost = calcCost(stats.input, stats.output);
    lines.push(
      `| Google Gemini | \`${modelName}\` | ${stats.calls} | ${stats.input.toLocaleString('en-US')} | ${stats.output.toLocaleString('en-US')} | ${stats.total.toLocaleString('en-US')} | $${cost.toFixed(4)} |`
    );
  }

  lines.push('', '## Calls by Purpose', '', '| Purpose | Calls |', '| --- | --- |');
  const purposeTotals = new Map<string, number>();
  for (const e of entries) {
    purposeTotals.set(e.purpose, (purposeTotals.get(e.purpose) ?? 0) + 1);
  }
  for (const [purpose, count] of purposeTotals.entries()) {
    lines.push(`| \`${purpose}\` | ${count} |`);
  }

  lines.push('');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const store = new DatasetStore();
  const agent = new CampaignAgent(store);

  let requests: MarketingRequest[] = args.sample ? [...store.sampleRequests] : [...store.requests];
  if (args.caseId) {
    const found =
      store.requests.find((r) => r.case_id === args.caseId) ??
      store.sampleRequests.find((r) => r.case_id === args.caseId);
    if (!found) {
      throw new Error(`Case ID not found: ${args.caseId}`);
    }
    requests = [found];
  } else if (args.limit !== null && args.limit > 0) {
    requests = requests.slice(0, args.limit);
  }

  console.log(
    `Loaded dataset: ${store.requests.length} scored requests, ${store.sampleRequests.length} sample requests, ${store.briefsByCampaignId.size} briefs, ${store.adsById.size} ads.`
  );
  console.log(`Selected ${requests.length} request(s) (mode=${args.dryRun ? 'dry-run' : 'gemini-agent'}).`);

  if (args.dryRun) {
    let validCount = 0;
    let totalPlacements = 0;
    let totalAbTests = 0;
    let missingBriefs = 0;
    const validationIssues: Array<{ case_id: string; errors: string[] }> = [];

    for (const req of requests) {
      const { evidence, validation } = agent.dryRunCase(req);
      if (!evidence.brief) missingBriefs++;
      totalPlacements += evidence.placements.length;
      totalAbTests += evidence.abTests.length;
      if (validation.valid) {
        validCount++;
      } else {
        validationIssues.push({ case_id: req.case_id, errors: validation.errors });
      }
    }

    console.log(`Dry-run complete across ${requests.length} requests:`);
    console.log(`- Campaign briefs missing: ${missingBriefs}`);
    console.log(`- Total placements analyzed: ${totalPlacements}`);
    console.log(`- Total A/B comparisons linked: ${totalAbTests}`);
    console.log(`- Baseline validator clean: ${validCount}/${requests.length}`);
    if (validationIssues.length > 0) {
      console.log(`- Cases needing Gemini rule handling (${validationIssues.length}):`);
      for (const item of validationIssues.slice(0, 10)) {
        console.log(`  * ${item.case_id}: ${item.errors.join(' | ')}`);
      }
    }
    console.log('Note: --dry-run does not invoke Gemini or write output.csv / usage_report.md.');
    return;
  }

  loadEnvFiles();
  if (!getGeminiApiKey()) {
    console.error(
      'GEMINI_API_KEY is not configured in environment variables or .env. Please add GEMINI_API_KEY in AI Studio Settings > Secrets before running the live batch agent (or pass --dry-run to verify data retrieval).'
    );
    process.exitCode = 1;
    return;
  }

  const isPartialOrSample = args.sample || args.limit !== null || args.caseId !== null;
  const outputPath = args.outputPath
    ? path.resolve(process.cwd(), args.outputPath)
    : isPartialOrSample
      ? path.resolve(process.cwd(), 'code', '.cache', args.sample ? 'sample_output_generated.csv' : 'partial_output.csv')
      : path.resolve(process.cwd(), 'output.csv');

  const checkpointPath = path.resolve(
    process.cwd(),
    'code',
    '.cache',
    args.sample ? 'checkpoint_sample.jsonl' : 'checkpoint.jsonl'
  );

  const { records, traces, tokenUsage } = await agent.runBatch(requests, {
    model: args.model,
    concurrency: args.concurrency,
    checkpointPath,
    resume: args.resume,
    inspectCreatives: !args.noMedia,
    onCaseComplete: (done, total, trace) => {
      const statusTag = trace.validation_passed ? 'OK' : `WARN(${trace.validation_errors.length})`;
      console.log(`[${done}/${total}] ${trace.case_id} (${trace.campaign_id}) -> ${statusTag} (${trace.duration_ms}ms)`);
    },
  });

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  writeOutputCsv(outputPath, records);
  console.log(`Wrote ${records.length} row(s) to ${outputPath}`);

  const invalidTraces = traces.filter((t) => !t.validation_passed);
  if (invalidTraces.length > 0) {
    console.warn(`Warning: ${invalidTraces.length} case(s) had post-repair validation warnings/errors.`);
  }

  if (!isPartialOrSample) {
    const usageReportPath = path.resolve(process.cwd(), 'code', 'evaluation', 'usage_report.md');
    const md = generateUsageReportMarkdown(tokenUsage, records.length, new Date().toISOString(), args.model);
    fs.writeFileSync(usageReportPath, md, 'utf-8');
    console.log(`Wrote token usage report to ${usageReportPath}`);
  }
}

main().catch((err) => {
  console.error('Fatal error in agent runner:', err);
  process.exitCode = 1;
});
