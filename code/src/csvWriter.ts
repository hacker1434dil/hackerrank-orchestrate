import fs from 'node:fs';
import { stringify } from 'csv-stringify/sync';
import type { CaseOutputRecord } from './types.js';

export const OUTPUT_HEADER = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
] as const;

export function writeOutputCsv(filePath: string, records: CaseOutputRecord[]): void {
  const rows = records.map((r) => [
    r.case_id,
    JSON.stringify(r.allocations_json),
    r.unallocated_budget_usd,
    JSON.stringify(r.decision_metrics_json),
    JSON.stringify(r.creative_recommendations_json),
    JSON.stringify(r.comparisons_json),
    JSON.stringify(r.evidence_refs_json),
    r.rationale.replace(/\r?\n+/g, ' ').trim(),
  ]);

  const csvContent = stringify([Array.from(OUTPUT_HEADER), ...rows], {
    record_delimiter: 'unix',
  });

  fs.writeFileSync(filePath, csvContent, 'utf-8');
}
