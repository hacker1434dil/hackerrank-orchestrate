import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'csv-parse/sync';
import type {
  AbTestRow,
  AdLimit,
  AdRecord,
  CampaignBrief,
  CaseScope,
  DeliveryRecord,
  MarketingRequest,
  OutcomeReport,
  SecondaryReport,
  VideoSegmentMetric,
} from './types.js';

export function formatMsRange(startMs: number, endMs: number): string {
  const fmt = (ms: number): string => {
    const totalSec = ms / 1000;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const secStr = Number.isInteger(secs)
      ? String(secs).padStart(2, '0')
      : secs.toFixed(1).padStart(4, '0');
    return `${String(mins).padStart(2, '0')}:${secStr}`;
  };
  return `${fmt(startMs)}–${fmt(endMs)}`;
}

export class DatasetStore {
  readonly datasetDir: string;

  readonly requests: MarketingRequest[] = [];
  readonly sampleRequests: MarketingRequest[] = [];
  readonly sampleOutputs = new Map<string, Record<string, string>>();
  readonly briefsByCampaignId = new Map<string, CampaignBrief>();

  readonly adsById = new Map<string, AdRecord>();
  readonly adsByCampaignId = new Map<string, AdRecord[]>();
  readonly scopesById = new Map<string, CaseScope>();
  readonly scopesByCaseId = new Map<string, CaseScope[]>();
  readonly deliveriesById = new Map<string, DeliveryRecord>();
  readonly deliveriesByScopeId = new Map<string, DeliveryRecord[]>();
  readonly outcomeReportsByDeliveryId = new Map<string, OutcomeReport[]>();
  readonly outcomeReportsById = new Map<string, OutcomeReport>();
  readonly secondaryReportsByDeliveryId = new Map<string, SecondaryReport[]>();
  readonly secondaryReportsById = new Map<string, SecondaryReport>();
  readonly adLimitsByScopeId = new Map<string, AdLimit[]>();
  readonly adLimitsById = new Map<string, AdLimit>();
  readonly abTestsByComparisonId = new Map<string, AbTestRow[]>();
  readonly abTestsByDeliveryId = new Map<string, AbTestRow[]>();
  readonly videoSegmentsByDeliveryId = new Map<string, VideoSegmentMetric[]>();
  readonly videoSegmentsById = new Map<string, VideoSegmentMetric>();

  constructor(datasetDir = path.resolve(process.cwd(), 'dataset')) {
    this.datasetDir = datasetDir;
    this.loadRequests();
    this.loadCampaignBriefs();
    this.loadSqliteDatabases();
  }

  private parseRequestsCsv(filePath: string): MarketingRequest[] {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const records = parse(raw, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
    }) as Array<Record<string, string>>;

    return records.map((r) => ({
      case_id: r.case_id.trim(),
      campaign_id: r.campaign_id.trim(),
      question: r.question.trim(),
      as_of: r.as_of.trim(),
      decision_deadline: r.decision_deadline.trim(),
      budget_usd: Number(r.budget_usd),
      objective: r.objective.trim() as MarketingRequest['objective'],
      success_event: r.success_event.trim(),
      outcome_value_usd: r.outcome_value_usd?.trim() ? Number(r.outcome_value_usd.trim()) : null,
      incentive_cost_usd: r.incentive_cost_usd?.trim() ? Number(r.incentive_cost_usd.trim()) : null,
      secondary_metric: r.secondary_metric.trim(),
      secondary_operator: r.secondary_operator.trim() as MarketingRequest['secondary_operator'],
      secondary_limit_pct: Number(r.secondary_limit_pct),
    }));
  }

  private loadRequests(): void {
    const mainCsv = path.join(this.datasetDir, 'marketing_requests.csv');
    if (fs.existsSync(mainCsv)) {
      this.requests.push(...this.parseRequestsCsv(mainCsv));
    }

    const sampleCsv = path.join(this.datasetDir, 'sample_marketing_requests.csv');
    if (fs.existsSync(sampleCsv)) {
      this.sampleRequests.push(...this.parseRequestsCsv(sampleCsv));
    }

    const sampleOutCsv = path.join(this.datasetDir, 'sample_output.csv');
    if (fs.existsSync(sampleOutCsv)) {
      const raw = fs.readFileSync(sampleOutCsv, 'utf-8');
      const rows = parse(raw, {
        columns: true,
        skip_empty_lines: true,
        bom: true,
      }) as Array<Record<string, string>>;
      for (const row of rows) {
        if (row.case_id) {
          this.sampleOutputs.set(row.case_id.trim(), row);
        }
      }
    }
  }

  private loadCampaignBriefs(): void {
    const briefsDir = path.join(this.datasetDir, 'campaign_briefs');
    const files = fs.readdirSync(briefsDir).filter((f) => f.endsWith('.md')).sort();

    for (const file of files) {
      const raw = fs.readFileSync(path.join(briefsDir, file), 'utf-8');
      const idMatch = raw.match(/\*\*Campaign ID\*\*\s*`([^`]+)`/i) || raw.match(/campaign_\d+/);
      if (!idMatch) {
        throw new Error(`Could not extract campaign_id from brief ${file}`);
      }
      const campaignId = idMatch[1] ?? idMatch[0];
      const titleMatch = raw.match(/^#\s+(.+)$/m);

      const extractSection = (heading: string): string => {
        const re = new RegExp(`^##\\s+${heading}\\s*\\n([\\s\\S]*?)(?=^##\\s+|\\Z)`, 'im');
        const m = raw.match(re);
        return m ? m[1].trim() : '';
      };

      const extractBullet = (label: string): string => {
        const re = new RegExp(`^-\\s+\\*\\*${label}\\*\\*\\s*(.+)$`, 'im');
        const m = raw.match(re);
        return m ? m[1].trim() : '';
      };

      this.briefsByCampaignId.set(campaignId, {
        campaign_id: campaignId,
        file_name: file,
        title: titleMatch ? titleMatch[1].trim() : file,
        raw_markdown: raw,
        about: extractSection('What the campaign is about'),
        primary_metric_text: extractBullet('Primary metric'),
        qualifying_outcome_text: extractBullet('Qualifying outcome'),
        total_budget_text: extractBullet('Total budget'),
        testing_allowance_text: extractBullet('Testing allowance'),
        decision_deadline_text: extractBullet('Decision deadline'),
      });
    }
  }

  private openReadOnly(fileName: string): DatabaseSync {
    const fullPath = path.join(this.datasetDir, fileName);
    return new DatabaseSync(fullPath, { readOnly: true });
  }

  private loadSqliteDatabases(): void {
    // 1. ads.sqlite
    {
      const db = this.openReadOnly('ads.sqlite');
      const rows = db.prepare('SELECT ad_id, campaign_id, ad_copy, cta, media_path, ad_source, brand FROM ads').all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const mediaPath = String(r.media_path ?? '');
        const mediaFiles = mediaPath
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        const ad: AdRecord = {
          ad_id: String(r.ad_id),
          campaign_id: String(r.campaign_id),
          ad_copy: String(r.ad_copy ?? ''),
          cta: String(r.cta ?? ''),
          media_path: mediaPath,
          media_files: mediaFiles,
          ad_source: String(r.ad_source) as 'campaign' | 'peer',
          brand: String(r.brand ?? ''),
        };
        this.adsById.set(ad.ad_id, ad);
        const list = this.adsByCampaignId.get(ad.campaign_id) ?? [];
        list.push(ad);
        this.adsByCampaignId.set(ad.campaign_id, list);
      }
      db.close();
    }

    // 2. case_scopes.sqlite
    {
      const db = this.openReadOnly('case_scopes.sqlite');
      const rows = db.prepare(
        'SELECT scope_id, case_id, country, region, audience, platform, channel, device, os, language, age_band, eligible, max_spend_usd FROM case_scopes'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const scope: CaseScope = {
          scope_id: String(r.scope_id),
          case_id: r.case_id != null ? String(r.case_id) : null,
          country: String(r.country ?? ''),
          region: String(r.region ?? ''),
          audience: String(r.audience ?? ''),
          platform: String(r.platform ?? ''),
          channel: String(r.channel ?? ''),
          device: String(r.device ?? ''),
          os: String(r.os ?? ''),
          language: String(r.language ?? ''),
          age_band: String(r.age_band ?? ''),
          eligible: r.eligible != null ? Number(r.eligible) : null,
          max_spend_usd: r.max_spend_usd != null ? Number(r.max_spend_usd) : null,
        };
        this.scopesById.set(scope.scope_id, scope);
        if (scope.case_id) {
          const list = this.scopesByCaseId.get(scope.case_id) ?? [];
          list.push(scope);
          this.scopesByCaseId.set(scope.case_id, list);
        }
      }
      db.close();
    }

    // 3. delivery_report.sqlite
    {
      const db = this.openReadOnly('delivery_report.sqlite');
      const rows = db.prepare(
        'SELECT delivery_id, scope_id, delivery_date, impressions, clicks, interactions, video_starts, spend_usd, ad_id FROM delivery_report'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const deliv: DeliveryRecord = {
          delivery_id: String(r.delivery_id),
          scope_id: String(r.scope_id),
          delivery_date: String(r.delivery_date),
          impressions: Number(r.impressions ?? 0),
          clicks: Number(r.clicks ?? 0),
          interactions: Number(r.interactions ?? 0),
          video_starts: r.video_starts != null ? Number(r.video_starts) : null,
          spend_usd: Number(r.spend_usd ?? 0),
          ad_id: String(r.ad_id),
        };
        this.deliveriesById.set(deliv.delivery_id, deliv);
        const list = this.deliveriesByScopeId.get(deliv.scope_id) ?? [];
        list.push(deliv);
        this.deliveriesByScopeId.set(deliv.scope_id, list);
      }
      db.close();
    }

    // 4. outcome_reports.sqlite
    {
      const db = this.openReadOnly('outcome_reports.sqlite');
      const rows = db.prepare(
        'SELECT report_id, delivery_id, event, stage, count, reported_on, settles_on, measurement_definition FROM outcome_reports'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const report: OutcomeReport = {
          report_id: String(r.report_id),
          delivery_id: String(r.delivery_id),
          event: String(r.event),
          stage: String(r.stage) as 'funnel' | 'outcome',
          count: r.count != null ? Number(r.count) : null,
          reported_on: String(r.reported_on),
          settles_on: r.settles_on != null ? String(r.settles_on) : null,
          measurement_definition: r.measurement_definition != null ? String(r.measurement_definition) : null,
        };
        this.outcomeReportsById.set(report.report_id, report);
        const list = this.outcomeReportsByDeliveryId.get(report.delivery_id) ?? [];
        list.push(report);
        this.outcomeReportsByDeliveryId.set(report.delivery_id, list);
      }
      db.close();
    }

    // 5. secondary_reports.sqlite
    {
      const db = this.openReadOnly('secondary_reports.sqlite');
      const rows = db.prepare(
        'SELECT report_id, delivery_id, metric, numerator, denominator, window_days, reported_on, settles_on FROM secondary_reports'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const report: SecondaryReport = {
          report_id: String(r.report_id),
          delivery_id: String(r.delivery_id),
          metric: String(r.metric),
          numerator: r.numerator != null ? Number(r.numerator) : null,
          denominator: r.denominator != null ? Number(r.denominator) : null,
          window_days: Number(r.window_days ?? 0),
          reported_on: String(r.reported_on),
          settles_on: r.settles_on != null ? String(r.settles_on) : null,
        };
        this.secondaryReportsById.set(report.report_id, report);
        const list = this.secondaryReportsByDeliveryId.get(report.delivery_id) ?? [];
        list.push(report);
        this.secondaryReportsByDeliveryId.set(report.delivery_id, list);
      }
      db.close();
    }

    // 6. ad_limits.sqlite
    {
      const db = this.openReadOnly('ad_limits.sqlite');
      const rows = db.prepare(
        'SELECT limit_id, scope_id, ad_id, max_spend_usd, remaining_capacity, effective_on, reported_on, reason FROM ad_limits'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const lim: AdLimit = {
          limit_id: String(r.limit_id),
          scope_id: String(r.scope_id),
          ad_id: String(r.ad_id),
          max_spend_usd: r.max_spend_usd != null ? Number(r.max_spend_usd) : null,
          remaining_capacity: r.remaining_capacity != null ? Number(r.remaining_capacity) : null,
          effective_on: String(r.effective_on),
          reported_on: String(r.reported_on),
          reason: String(r.reason ?? ''),
        };
        this.adLimitsById.set(lim.limit_id, lim);
        const list = this.adLimitsByScopeId.get(lim.scope_id) ?? [];
        list.push(lim);
        this.adLimitsByScopeId.set(lim.scope_id, list);
      }
      db.close();
    }

    // 7. ab_tests.sqlite
    {
      const db = this.openReadOnly('ab_tests.sqlite');
      const rows = db.prepare(
        'SELECT comparison_id, arm_id, delivery_id, assignment_method, changed_element, held_fixed, reported_on FROM ab_tests'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const row: AbTestRow = {
          comparison_id: String(r.comparison_id),
          arm_id: String(r.arm_id),
          delivery_id: String(r.delivery_id),
          assignment_method: String(r.assignment_method ?? ''),
          changed_element: String(r.changed_element ?? ''),
          held_fixed: String(r.held_fixed ?? ''),
          reported_on: String(r.reported_on),
        };
        const compList = this.abTestsByComparisonId.get(row.comparison_id) ?? [];
        compList.push(row);
        this.abTestsByComparisonId.set(row.comparison_id, compList);

        const delivList = this.abTestsByDeliveryId.get(row.delivery_id) ?? [];
        delivList.push(row);
        this.abTestsByDeliveryId.set(row.delivery_id, delivList);
      }
      db.close();
    }

    // 8. video_segment_metrics.sqlite
    {
      const db = this.openReadOnly('video_segment_metrics.sqlite');
      const rows = db.prepare(
        'SELECT segment_report_id, delivery_id, segment_start_ms, segment_end_ms, playbacks_at_start, playbacks_at_end, cta_clicks, reported_on FROM video_segment_metrics'
      ).all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const startMs = Number(r.segment_start_ms ?? 0);
        const endMs = Number(r.segment_end_ms ?? 0);
        const pbStart = Number(r.playbacks_at_start ?? 0);
        const ctaClicks = Number(r.cta_clicks ?? 0);
        const seg: VideoSegmentMetric = {
          segment_report_id: String(r.segment_report_id),
          delivery_id: String(r.delivery_id),
          segment_start_ms: startMs,
          segment_end_ms: endMs,
          segment_range_formatted: formatMsRange(startMs, endMs),
          playbacks_at_start: pbStart,
          playbacks_at_end: Number(r.playbacks_at_end ?? 0),
          cta_clicks: ctaClicks,
          cta_clicks_per_100_starts: pbStart > 0 ? Math.round((ctaClicks / pbStart) * 10000) / 100 : null,
          reported_on: String(r.reported_on),
        };
        this.videoSegmentsById.set(seg.segment_report_id, seg);
        const list = this.videoSegmentsByDeliveryId.get(seg.delivery_id) ?? [];
        list.push(seg);
        this.videoSegmentsByDeliveryId.set(seg.delivery_id, list);
      }
      db.close();
    }
  }
}
