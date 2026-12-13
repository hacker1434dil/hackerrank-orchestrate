import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import express from 'express';
import { CampaignAgent, DEFAULT_GEMINI_MODEL } from './code/src/agent.js';
import { writeOutputCsv } from './code/src/csvWriter.js';
import { DatasetStore } from './code/src/db.js';
import { generateUsageReportMarkdown } from './code/main.js';
import { evaluateCaseRecord, renderEvaluationMarkdown } from './code/evaluation/main.js';

const PORT = Number(process.env.PORT || 3000);
const app = express();
app.use(express.json());

let storeInstance: DatasetStore | null = null;
function getStore(): DatasetStore {
  if (!storeInstance) {
    storeInstance = new DatasetStore();
  }
  return storeInstance;
}

interface JobState {
  running: boolean;
  mode: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  done: number;
  total: number;
  lastError: string | null;
}

const jobState: JobState = {
  running: false,
  mode: null,
  startedAt: null,
  finishedAt: null,
  done: 0,
  total: 0,
  lastError: null,
};

function countLinesIfExists(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  return fs.readFileSync(filePath, 'utf-8').split('\n').filter(Boolean).length;
}

app.get('/', (_req, res) => {
  const store = getStore();
  const outputCsvPath = path.resolve(process.cwd(), 'output.csv');
  const outputRows = Math.max(0, countLinesIfExists(outputCsvPath) - 1);
  const tracesDir = path.resolve(process.cwd(), 'code', 'evaluation', 'traces');
  const traceCount = fs.existsSync(tracesDir)
    ? fs.readdirSync(tracesDir).filter((f) => f.endsWith('.json')).length
    : 0;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Are the Campaigns Working? — Batch Decision Agent</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; line-height: 1.55; color: #111827; background: #f9fafb; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 18px 20px; margin-top: 16px; }
    code, pre { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 0.9rem; }
    pre { padding: 12px; overflow-x: auto; }
    ul { margin: 8px 0 0 18px; }
  </style>
</head>
<body>
  <h1>Are the Campaigns Working?</h1>
  <p>Server-side batch marketing decision agent and evaluator (TypeScript / Node.js).</p>
  <div class="card">
    <strong>Dataset &amp; Artifacts</strong>
    <ul>
      <li>Scored requests loaded: ${store.requests.length}</li>
      <li>Sample requests loaded: ${store.sampleRequests.length}</li>
      <li>Campaign briefs mapped: ${store.briefsByCampaignId.size}</li>
      <li>Catalog ads loaded: ${store.adsById.size}</li>
      <li>Gemini API configured: ${Boolean(process.env.GEMINI_API_KEY) ? 'Yes' : 'No (set GEMINI_API_KEY in AI Studio Secrets)'}</li>
      <li>Default model: <code>${DEFAULT_GEMINI_MODEL}</code></li>
      <li>Generated <code>output.csv</code> rows: ${outputRows}</li>
      <li>Saved case traces: ${traceCount}</li>
    </ul>
  </div>
  <div class="card">
    <strong>CLI &amp; API Endpoints</strong>
    <pre>npm run agent -- --dry-run    # Validate retrieval across 500 cases
npm run agent                 # Run full 500-case Gemini batch -> output.csv
npm run evaluate              # Evaluate output.csv -> code/evaluation/evaluation.md
npm run package               # Build clean code.zip submission archive</pre>
    <ul>
      <li><code>GET /api/health</code> — readiness check</li>
      <li><code>GET /api/status</code> — dataset, batch progress, and artifact counts</li>
      <li><code>POST /api/run</code> — start batch run (<code>?sample=true</code>, <code>?limit=N</code>, <code>?dryRun=true</code>, <code>?resume=true</code>)</li>
      <li><code>POST /api/evaluate</code> — run evaluator on <code>output.csv</code> (or <code>?sample=true</code> on <code>dataset/sample_output.csv</code>)</li>
    </ul>
  </div>
</body>
</html>`);
});

app.get('/api/health', (_req, res) => {
  const store = getStore();
  res.json({
    ok: true,
    datasetLoaded: store.requests.length === 500 && store.briefsByCampaignId.size === 30,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_GEMINI_MODEL,
  });
});

app.get('/api/status', (_req, res) => {
  const store = getStore();
  const outputCsvPath = path.resolve(process.cwd(), 'output.csv');
  const checkpointPath = path.resolve(process.cwd(), 'code', '.cache', 'checkpoint.jsonl');
  const tracesDir = path.resolve(process.cwd(), 'code', 'evaluation', 'traces');
  const evalMdPath = path.resolve(process.cwd(), 'code', 'evaluation', 'evaluation.md');
  const usageMdPath = path.resolve(process.cwd(), 'code', 'evaluation', 'usage_report.md');

  res.json({
    scoredRequests: store.requests.length,
    sampleRequests: store.sampleRequests.length,
    campaignBriefs: store.briefsByCampaignId.size,
    ads: store.adsById.size,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    model: DEFAULT_GEMINI_MODEL,
    job: jobState,
    artifacts: {
      outputCsvExists: fs.existsSync(outputCsvPath),
      outputCsvRows: Math.max(0, countLinesIfExists(outputCsvPath) - 1),
      checkpointEntries: countLinesIfExists(checkpointPath),
      traceFiles: fs.existsSync(tracesDir)
        ? fs.readdirSync(tracesDir).filter((f) => f.endsWith('.json')).length
        : 0,
      evaluationReportBytes: fs.existsSync(evalMdPath) ? fs.statSync(evalMdPath).size : 0,
      usageReportBytes: fs.existsSync(usageMdPath) ? fs.statSync(usageMdPath).size : 0,
    },
  });
});

app.post('/api/run', (req, res) => {
  if (jobState.running) {
    res.status(409).json({ error: 'A batch job is already running.', job: jobState });
    return;
  }

  const sample = req.query.sample === 'true';
  const dryRun = req.query.dryRun === 'true';
  const resume = req.query.resume === 'true';
  const limit = req.query.limit ? Number(req.query.limit) : null;

  if (!dryRun && !process.env.GEMINI_API_KEY) {
    res.status(400).json({
      error: 'GEMINI_API_KEY is not configured. Configure it in server environment / AI Studio Secrets, or pass ?dryRun=true.',
    });
    return;
  }

  const store = getStore();
  const agent = new CampaignAgent(store);
  let requests = sample ? [...store.sampleRequests] : [...store.requests];
  if (limit && limit > 0) requests = requests.slice(0, limit);

  if (dryRun) {
    let validCount = 0;
    for (const r of requests) {
      const { validation } = agent.dryRunCase(r);
      if (validation.valid) validCount++;
    }
    res.json({ ok: true, mode: 'dry-run', total: requests.length, baselineValid: validCount });
    return;
  }

  jobState.running = true;
  jobState.mode = sample ? 'sample' : limit ? `limit-${limit}` : 'full';
  jobState.startedAt = new Date().toISOString();
  jobState.finishedAt = null;
  jobState.done = 0;
  jobState.total = requests.length;
  jobState.lastError = null;

  void (async () => {
    try {
      const isPartialOrSample = sample || Boolean(limit);
      const outputPath = isPartialOrSample
        ? path.resolve(process.cwd(), 'code', '.cache', sample ? 'sample_output_generated.csv' : 'partial_output.csv')
        : path.resolve(process.cwd(), 'output.csv');
      const checkpointPath = path.resolve(
        process.cwd(),
        'code',
        '.cache',
        sample ? 'checkpoint_sample.jsonl' : 'checkpoint.jsonl'
      );

      const { records, tokenUsage } = await agent.runBatch(requests, {
        model: DEFAULT_GEMINI_MODEL,
        resume,
        checkpointPath,
        onCaseComplete: (done) => {
          jobState.done = done;
        },
      });

      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      writeOutputCsv(outputPath, records);

      if (!isPartialOrSample) {
        const usageMdPath = path.resolve(process.cwd(), 'code', 'evaluation', 'usage_report.md');
        const md = generateUsageReportMarkdown(tokenUsage, records.length, new Date().toISOString(), DEFAULT_GEMINI_MODEL);
        fs.writeFileSync(usageMdPath, md, 'utf-8');
      }
    } catch (err) {
      jobState.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      jobState.running = false;
      jobState.finishedAt = new Date().toISOString();
    }
  })();

  res.status(202).json({ ok: true, message: 'Batch run started', job: jobState });
});

app.post('/api/evaluate', (req, res) => {
  const sample = req.query.sample === 'true';
  const store = getStore();
  const agent = new CampaignAgent(store);
  const requests = sample ? [...store.sampleRequests] : [...store.requests];
  const csvPath = sample
    ? path.resolve(process.cwd(), 'dataset', 'sample_output.csv')
    : path.resolve(process.cwd(), 'output.csv');

  if (!fs.existsSync(csvPath)) {
    res.status(404).json({ error: `CSV not found at ${path.relative(process.cwd(), csvPath)}` });
    return;
  }

  const raw = fs.readFileSync(csvPath, 'utf-8');
  const rows = parse(raw, { columns: true, skip_empty_lines: true, bom: true }) as Array<Record<string, string>>;
  const byId = new Map(
    rows.map((r) => [
      r.case_id.trim(),
      {
        case_id: r.case_id.trim(),
        allocations_json: JSON.parse(r.allocations_json || '[]'),
        unallocated_budget_usd: Number(r.unallocated_budget_usd),
        decision_metrics_json: JSON.parse(r.decision_metrics_json || '[]'),
        creative_recommendations_json: JSON.parse(r.creative_recommendations_json || '[]'),
        comparisons_json: JSON.parse(r.comparisons_json || '[]'),
        evidence_refs_json: JSON.parse(r.evidence_refs_json || '[]'),
        rationale: String(r.rationale ?? ''),
      },
    ])
  );

  const results = requests.map((r) =>
    evaluateCaseRecord(r, byId.get(r.case_id), store, agent.tools, agent.analytics, agent.validator)
  );
  const passed = results.filter((r) => r.verdict === 'PASS').length;
  const outMdPath = sample
    ? path.resolve(process.cwd(), 'code', '.cache', 'sample_evaluation.md')
    : path.resolve(process.cwd(), 'code', 'evaluation', 'evaluation.md');
  fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
  fs.writeFileSync(outMdPath, renderEvaluationMarkdown(results, path.relative(process.cwd(), csvPath), false), 'utf-8');

  res.json({
    ok: true,
    evaluated: results.length,
    passed,
    failed: results.length - passed,
    reportPath: path.relative(process.cwd(), outMdPath),
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
});
