import fs from 'node:fs';
import path from 'node:path';
import { ThinkingLevel, Type, type Schema } from '@google/genai';
import { AnalyticsEngine, round2 } from './analytics.js';
import { CreativeInspector, createGeminiClient, withRetry } from './creative.js';
import type { DatasetStore } from './db.js';
import { RetrievalTools } from './tools.js';
import type {
  AnalyzedAbTest,
  CampaignBrief,
  CaseOutputRecord,
  CaseScope,
  CaseTrace,
  CreativeInspectionResult,
  MarketingRequest,
  PlacementMetrics,
  SecondaryReport,
  TokenUsageEntry,
  ToolCallTrace,
} from './types.js';
import { DecisionValidator } from './validator.js';

export const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const CASE_OUTPUT_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    case_id: { type: Type.STRING },
    allocations_json: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING },
          scope: {
            type: Type.OBJECT,
            properties: {
              scope_id: { type: Type.STRING },
            },
            required: ['scope_id'],
          },
          allocation_usd: { type: Type.NUMBER },
        },
        required: ['ad_variant_id', 'scope', 'allocation_usd'],
      },
    },
    unallocated_budget_usd: { type: Type.NUMBER },
    decision_metrics_json: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING },
          scope: {
            type: Type.OBJECT,
            properties: {
              scope_id: { type: Type.STRING },
            },
            required: ['scope_id'],
          },
          spend_usd: { type: Type.NUMBER, nullable: true },
          qualifying_outcomes: { type: Type.NUMBER, nullable: true },
          primary: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              value: { type: Type.NUMBER, nullable: true },
              unit: { type: Type.STRING },
              status: {
                type: Type.STRING,
                enum: ['confirmed', 'pending', 'unavailable', 'partial_window', 'projected'],
              },
            },
            required: ['name', 'value', 'unit', 'status'],
          },
          secondary: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              value: { type: Type.NUMBER, nullable: true },
              unit: { type: Type.STRING },
              status: {
                type: Type.STRING,
                enum: ['confirmed', 'pending', 'unavailable', 'partial_window', 'projected'],
              },
              operator: { type: Type.STRING, enum: ['<=', '>='] },
              limit: { type: Type.NUMBER },
              meets_limit: { type: Type.BOOLEAN, nullable: true },
              numerator: { type: Type.NUMBER, nullable: true },
              denominator: { type: Type.NUMBER, nullable: true },
            },
            required: ['name', 'value', 'unit', 'status', 'operator', 'limit', 'meets_limit'],
          },
        },
        required: ['ad_variant_id', 'scope', 'primary', 'secondary'],
      },
    },
    creative_recommendations_json: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          ad_variant_id: { type: Type.STRING, nullable: true },
          element: { type: Type.STRING },
          proposed_change: { type: Type.STRING },
          reference: { type: Type.STRING, nullable: true },
          reason: { type: Type.STRING, nullable: true },
          source_id: { type: Type.STRING, nullable: true },
        },
        required: ['ad_variant_id', 'element', 'proposed_change'],
      },
    },
    comparisons_json: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          status: { type: Type.STRING, enum: ['analyzed', 'proposed'] },
          comparison_id: { type: Type.STRING, nullable: true },
          arms: { type: Type.ARRAY, items: { type: Type.STRING } },
          varied: { type: Type.ARRAY, items: { type: Type.STRING } },
          held_fixed: { type: Type.ARRAY, items: { type: Type.STRING } },
          finding: { type: Type.STRING, nullable: true },
          decision_rule: { type: Type.STRING, nullable: true },
          estimated_cost_usd: { type: Type.NUMBER, nullable: true },
          available_for_test_usd: { type: Type.NUMBER, nullable: true },
          fits_budget: { type: Type.BOOLEAN, nullable: true },
          fits_deadline: { type: Type.BOOLEAN, nullable: true },
        },
        required: ['status', 'comparison_id', 'arms', 'varied', 'held_fixed'],
      },
    },
    evidence_refs_json: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          source_id: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['source_id', 'detail'],
      },
    },
    rationale: { type: Type.STRING },
  },
  required: [
    'case_id',
    'allocations_json',
    'unallocated_budget_usd',
    'decision_metrics_json',
    'creative_recommendations_json',
    'comparisons_json',
    'evidence_refs_json',
    'rationale',
  ],
};

export interface GatheredCaseEvidence {
  request: MarketingRequest;
  brief: CampaignBrief | null;
  scopes: CaseScope[];
  placements: PlacementMetrics[];
  extraSecondaryMetricsByPlacement: Map<string, SecondaryReport[]>;
  abTests: AnalyzedAbTest[];
  referencedDeliveries: string[];
  referencedDeliveryDetails: ReturnType<RetrievalTools['get_delivery_by_id']>[];
  peerPerformance: ReturnType<RetrievalTools['get_peer_performance']>;
  campaignAds: ReturnType<RetrievalTools['get_campaign_ads']>;
  baselineAllocations: ReturnType<AnalyticsEngine['suggestBaselineAllocations']>;
  toolCalls: ToolCallTrace[];
}

export interface AgentRunOptions {
  model?: string;
  concurrency?: number;
  tracesDir?: string;
  checkpointPath?: string;
  resume?: boolean;
  inspectCreatives?: boolean;
  onCaseComplete?: (done: number, total: number, trace: CaseTrace) => void;
}

const SYSTEM_INSTRUCTION = `You are a senior quantitative marketing strategist and media-allocation decision agent.
You must produce an evidence-backed, constraint-compliant campaign budget plan in strict JSON matching the provided schema.

CRITICAL RULES:
1. EVIDENCE CUTOFF (as_of): Only rely on deliveries with delivery_date <= as_of, reports with reported_on <= as_of, and ad_limits with reported_on <= as_of AND effective_on <= as_of. Never use post-cutoff evidence.
2. SETTLEMENT & STATUS:
   - Outcomes or secondary metrics with settles_on > as_of or null numerator/count are "pending" (meets_limit: null). Do NOT allocate budget to placements whose required primary outcome or secondary limit is pending/unavailable, unless the request explicitly gives a deterministic partial-cohort or fixed-booking projection rule.
   - Check ALL visible outcome_reports for a delivery: a later signed/reconciled snapshot replaces an earlier operational snapshot. Verify measurement_definition matches the brief's qualifying outcome.
   - Check extra secondary metrics in extraSecondaryMetricsByPlacement when the question or brief sets extra safeguards (e.g., misrouting rate, assignment share).
3. ELIGIBILITY, CAPS & UNSTRUCTURED AD_LIMITS:
   - Only fund campaign ads (ad_source === "campaign") in eligible scopes (eligible === 1). Never fund peer ads or ineligible scopes.
   - Respect scope.max_spend_usd, effective ad_limits.max_spend_usd, total budget_usd, and any shared ad caps across multiple ads.
   - Read ALL ad_limits reasons and question rules carefully for: whole-block / full-budget booking constraints ("no partial blocks"), minimum confirmed outcome thresholds, creative-placement clearances (e.g. max 4s video slot, specific visual variant cleared, language matching), and test pricing/timing rules.
   - Omit $0 allocations from allocations_json. Ensure sum(allocations_json) + unallocated_budget_usd === budget_usd.
4. A/B COMPARISONS & POOLING:
   - Include all relevant analyzed tests (status: "analyzed", exact comparison_id and arm_ids) with spend, qualifying outcomes, primary & secondary metrics, limit pass/fail, and pooling caveats from assignment_method (do not pool deliveries across incompatible lists, repeat shoppers, or open cohorts).
   - Distinguish isolated single-element edits from confounded multi-element variants (only credit a specific creative element when held_fixed proves it was isolated).
   - Propose a follow-up test (status: "proposed", comparison_id: null) when the question asks what to test next or when additional evidence could change the decision. When test prices/fees/deadlines are provided in the question or ad_limits, compute estimated_cost_usd, available_for_test_usd (from remaining budget after rollout), fits_budget, and fits_deadline (including delivery + reporting window settlement).
5. CREATIVE RECOMMENDATIONS & MULTIMODAL GROUNDING:
   - Cite ONLY creative details directly observed in the supplied ad_copy, cta, video_segment_metrics, or Gemini multimodal creative_inspections (exact MM:SS–MM:SS timestamps, frame details, visible text/offers, visual elements). Never invent visual details.
   - When recommending an edit to an existing ad (e.g., changing an ad's video opening or copy), set ad_variant_id to that existing ad's ID (e.g., "ad_13"). Set ad_variant_id: null ONLY when proposing a brand-new creative concept with no base variant.
6. METRICS, CITATIONS & RATIONALE:
   - In decision_metrics_json, set primary.name to request.objective ("cost_per_outcome", "max_confirmed_outcomes", or "net_value"), and set secondary.unit to "percent".
   - Every source_id in evidence_refs_json must be a real ID from the retrieved records (case_XX, campaign_XX, scope_XX, ad_XX, delivery_XX, outcome-report_XX, secondary-report_XX, ad-limit_XX, ab-test_XX, video-segment_XX).
   - Write concise single-line rationale explaining how the plan achieves the client's objective within budget and limits.`;

export class CampaignAgent {
  readonly tools: RetrievalTools;
  readonly analytics: AnalyticsEngine;
  readonly inspector: CreativeInspector;
  readonly validator: DecisionValidator;

  constructor(
    private readonly store: DatasetStore,
    cacheDir = path.resolve(process.cwd(), 'code', '.cache')
  ) {
    this.tools = new RetrievalTools(store);
    this.analytics = new AnalyticsEngine(store, this.tools);
    this.inspector = new CreativeInspector(store.datasetDir, cacheDir);
    this.validator = new DecisionValidator(store, this.tools);
  }

  gatherCaseEvidence(req: MarketingRequest): GatheredCaseEvidence {
    const toolCalls: ToolCallTrace[] = [];

    const brief = this.tools.get_campaign_brief(req.campaign_id);
    toolCalls.push({
      tool: 'get_campaign_brief',
      args: { campaign_id: req.campaign_id },
      result_summary: brief ? `Loaded ${brief.file_name} (${brief.title})` : 'No brief found',
    });

    const scopes = this.tools.get_case_scopes(req.case_id);
    toolCalls.push({
      tool: 'get_case_scopes',
      args: { case_id: req.case_id },
      result_summary: `Retrieved ${scopes.length} scopes (${scopes.filter((s) => s.eligible === 1).length} eligible)`,
    });

    const analysis = this.analytics.analyzeCasePlacements(req);
    toolCalls.push({
      tool: 'get_ad_performance',
      args: { case_id: req.case_id, as_of: req.as_of },
      result_summary: `Analyzed ${analysis.placements.length} (ad, scope) placements`,
    });

    const campaignAds = this.tools.get_campaign_ads(req.campaign_id);
    toolCalls.push({
      tool: 'get_campaign_ads',
      args: { campaign_id: req.campaign_id },
      result_summary: `Found ${campaignAds.length} campaign & peer ads for ${req.campaign_id}`,
    });

    const peerPerformance = this.tools.get_peer_performance(
      req.campaign_id,
      req.as_of,
      analysis.referencedDeliveries
    );
    toolCalls.push({
      tool: 'get_peer_performance',
      args: {
        campaign_id: req.campaign_id,
        as_of: req.as_of,
        explicitDeliveryIds: analysis.referencedDeliveries,
      },
      result_summary: `Retrieved ${peerPerformance.length} peer/referenced deliveries`,
    });

    const referencedDeliveryDetails = analysis.referencedDeliveries
      .map((did) => this.tools.get_delivery_by_id(did, req.as_of))
      .filter((d): d is NonNullable<typeof d> => d !== null);

    if (analysis.abTests.length > 0) {
      toolCalls.push({
        tool: 'get_completed_ab_tests',
        args: { case_id: req.case_id, as_of: req.as_of },
        result_summary: `Analyzed ${analysis.abTests.length} A/B comparisons (${analysis.abTests.map((t) => t.comparison_id).join(', ')})`,
      });
    }

    const baselineAllocations = this.analytics.suggestBaselineAllocations(req, analysis.placements);

    return {
      request: req,
      brief,
      scopes,
      placements: analysis.placements,
      extraSecondaryMetricsByPlacement: analysis.extraSecondaryMetricsByPlacement,
      abTests: analysis.abTests,
      referencedDeliveries: analysis.referencedDeliveries,
      referencedDeliveryDetails,
      peerPerformance,
      campaignAds,
      baselineAllocations,
      toolCalls,
    };
  }

  private selectAdsForCreativeInspection(evidence: GatheredCaseEvidence): string[] {
    const q = evidence.request.question.toLowerCase();
    const hasCreativeSignal =
      /creative|video|image|carousel|copy|cta|visual|opening|scene|frame|timestamp|second|crop|dark|light|color|label|text|language|telugu|hindi|spanish|french|version|cleared|clearance|new ad|new creative|draft|brief|peer|competitor|test|compare|a\/b|follow-up|hook|shot|demo|packaging|bottle|flavor|price|headline|ad_\d+/i.test(
        q
      ) ||
      evidence.abTests.length > 0 ||
      evidence.placements.some(
        (p) =>
          p.video_segments.length > 0 ||
          p.all_visible_ad_limits.some((l) =>
            /clear|creative|video|second|copy|language|version|crop|dark|light|text|image/i.test(l.reason)
          )
      );

    if (!hasCreativeSignal) return [];

    const adIds = new Set<string>();
    for (const p of evidence.placements) {
      adIds.add(p.ad_id);
    }
    for (const ref of evidence.referencedDeliveryDetails) {
      if (ref?.ad) adIds.add(ref.ad.ad_id);
    }
    if (/peer|competitor|new creative|new ad|draft|test|creative|idea|benchmark/i.test(q)) {
      for (const peer of evidence.peerPerformance) {
        adIds.add(peer.ad.ad_id);
      }
      for (const ad of evidence.campaignAds) {
        adIds.add(ad.ad_id);
      }
    }
    return Array.from(adIds).sort();
  }

  private buildCasePromptPayload(
    evidence: GatheredCaseEvidence,
    creativeInspections: CreativeInspectionResult[]
  ): string {
    const extraSecObj: Record<string, SecondaryReport[]> = {};
    for (const [k, v] of evidence.extraSecondaryMetricsByPlacement.entries()) {
      extraSecObj[k] = v;
    }

    const payload = {
      request: evidence.request,
      campaign_brief: evidence.brief
        ? {
            campaign_id: evidence.brief.campaign_id,
            title: evidence.brief.title,
            about: evidence.brief.about,
            primary_metric_text: evidence.brief.primary_metric_text,
            qualifying_outcome_text: evidence.brief.qualifying_outcome_text,
            total_budget_text: evidence.brief.total_budget_text,
            testing_allowance_text: evidence.brief.testing_allowance_text,
            decision_deadline_text: evidence.brief.decision_deadline_text,
          }
        : null,
      case_scopes: evidence.scopes,
      placements: evidence.placements.map((p) => ({
        ad_id: p.ad_id,
        scope_id: p.scope_id,
        region: p.region,
        audience: p.audience,
        channel: p.channel,
        os: p.os,
        language: p.language,
        scope_eligible: p.scope_eligible,
        scope_max_spend_usd: p.scope_max_spend_usd,
        effective_ad_limit: p.effective_ad_limit,
        all_visible_ad_limits: p.all_visible_ad_limits,
        effective_cap_usd: p.effective_cap_usd,
        delivery_ids: p.delivery_ids,
        deliveries: p.deliveries.map((d) => ({
          delivery_id: d.delivery_id,
          delivery_date: d.delivery_date,
          impressions: d.impressions,
          clicks: d.clicks,
          interactions: d.interactions,
          video_starts: d.video_starts,
          spend_usd: d.spend_usd,
        })),
        spend_usd: p.spend_usd,
        impressions: p.impressions,
        clicks: p.clicks,
        interactions: p.interactions,
        video_starts: p.video_starts,
        funnel_counts: p.funnel_counts,
        outcome_reports_used: p.outcome_reports_used,
        all_visible_outcome_reports: p.all_visible_outcome_reports,
        qualifying_outcomes: p.qualifying_outcomes,
        primary_status: p.primary_status,
        primary_value: p.primary_value,
        primary_unit: p.primary_unit,
        secondary_reports_used: p.secondary_reports_used,
        all_visible_secondary_reports: p.all_visible_secondary_reports,
        secondary_numerator: p.secondary_numerator,
        secondary_denominator: p.secondary_denominator,
        secondary_value: p.secondary_value,
        secondary_status: p.secondary_status,
        secondary_meets_limit: p.secondary_meets_limit,
        secondary_expected_settles_on: p.secondary_expected_settles_on,
        video_segments: p.video_segments,
      })),
      extra_secondary_metrics_by_placement: extraSecObj,
      completed_ab_tests: evidence.abTests,
      campaign_and_peer_ads_catalog: evidence.campaignAds.map((a) => ({
        ad_id: a.ad_id,
        ad_source: a.ad_source,
        brand: a.brand,
        ad_copy: a.ad_copy,
        cta: a.cta,
        media_files: a.media_files,
      })),
      referenced_or_peer_deliveries: evidence.peerPerformance.map((pp) => ({
        delivery: pp.delivery,
        ad: {
          ad_id: pp.ad.ad_id,
          ad_source: pp.ad.ad_source,
          brand: pp.ad.brand,
          ad_copy: pp.ad.ad_copy,
          cta: pp.ad.cta,
          media_files: pp.ad.media_files,
        },
        scope: pp.scope,
        outcome_reports: pp.outcomeReports,
        secondary_reports: pp.secondaryReports,
        video_segments: pp.videoSegments,
      })),
      creative_inspections: creativeInspections,
      deterministic_baseline_suggestion: evidence.baselineAllocations,
    };

    return JSON.stringify(payload);
  }

  private normalizeOutput(req: MarketingRequest, raw: CaseOutputRecord): CaseOutputRecord {
    const cleanAllocs = (Array.isArray(raw.allocations_json) ? raw.allocations_json : [])
      .filter((a) => a && typeof a.allocation_usd === 'number' && a.allocation_usd > 0)
      .map((a) => ({
        ad_variant_id: String(a.ad_variant_id),
        scope: { scope_id: String(a.scope?.scope_id ?? '') },
        allocation_usd: round2(Number(a.allocation_usd)),
      }));

    const allocSum = round2(cleanAllocs.reduce((acc, a) => acc + a.allocation_usd, 0));
    const unalloc = round2(req.budget_usd - allocSum);

    return {
      case_id: req.case_id,
      allocations_json: cleanAllocs,
      unallocated_budget_usd: unalloc >= -0.01 && unalloc <= req.budget_usd + 0.01 ? Math.max(0, unalloc) : round2(Number(raw.unallocated_budget_usd ?? 0)),
      decision_metrics_json: Array.isArray(raw.decision_metrics_json) ? raw.decision_metrics_json : [],
      creative_recommendations_json: Array.isArray(raw.creative_recommendations_json)
        ? raw.creative_recommendations_json
        : [],
      comparisons_json: Array.isArray(raw.comparisons_json) ? raw.comparisons_json : [],
      evidence_refs_json: Array.isArray(raw.evidence_refs_json) ? raw.evidence_refs_json : [],
      rationale: String(raw.rationale ?? '').replace(/\r?\n+/g, ' ').trim(),
    };
  }

  private buildThinkingConfig(model: string): Record<string, unknown> | undefined {
    if (model.startsWith('gemini-4') || model.includes('gemini-3') || model.includes('gemini-2.5')) {
      return { thinkingLevel: ThinkingLevel.MEDIUM };
    }
    return undefined;
  }

  async solveCase(req: MarketingRequest, model = DEFAULT_GEMINI_MODEL, inspectCreatives = true): Promise<CaseTrace> {
    const startMs = Date.now();
    const evidence = this.gatherCaseEvidence(req);
    const tokenUsage: TokenUsageEntry[] = [];
    const creativeInspections: CreativeInspectionResult[] = [];
    const inspectionTrace: CaseTrace['creative_inspections'] = [];

    if (inspectCreatives) {
      const adIdsToInspect = this.selectAdsForCreativeInspection(evidence);
      const adsToInspect = adIdsToInspect
        .map((adId) => this.store.adsById.get(adId))
        .filter((ad): ad is NonNullable<typeof ad> => Boolean(ad));

      const inspected = await Promise.all(
        adsToInspect.map((ad) => this.inspector.inspectCreative(ad, req.case_id, model).then((out) => ({ ad, ...out })))
      );

      for (const { ad, result, cached, usage } of inspected) {
        creativeInspections.push(result);
        inspectionTrace.push({
          ad_id: ad.ad_id,
          media_type: result.media_type,
          inspected_with_gemini: result.inspected_with_gemini,
          cached,
        });
        evidence.toolCalls.push({
          tool: 'inspect_creative',
          args: { ad_id: ad.ad_id, media_files: ad.media_files },
          result_summary: result.error
            ? `Failed: ${result.error}`
            : `${cached ? '[CACHE] ' : ''}${result.media_type}: ${result.visual_summary.slice(0, 120)}`,
        });
        if (usage) tokenUsage.push(usage);
      }
    }

    const ai = createGeminiClient();
    const evidenceJson = this.buildCasePromptPayload(evidence, creativeInspections);
    const thinkingConfig = this.buildThinkingConfig(model);

    const callModel = async (
      promptText: string,
      purpose: TokenUsageEntry['purpose']
    ): Promise<CaseOutputRecord> => {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            responseSchema: CASE_OUTPUT_SCHEMA,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        })
      );

      if (response.usageMetadata) {
        tokenUsage.push({
          case_id: req.case_id,
          purpose,
          model,
          input_tokens: response.usageMetadata.promptTokenCount ?? 0,
          output_tokens: response.usageMetadata.candidatesTokenCount ?? 0,
          total_tokens: response.usageMetadata.totalTokenCount ?? 0,
          timestamp: new Date().toISOString(),
        });
      }

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as CaseOutputRecord;
      return this.normalizeOutput(req, parsed);
    };

    const initialPrompt = [
      `Analyze marketing case ${req.case_id} and produce the complete JSON decision plan.`,
      `Remember: respect as_of=${req.as_of}, decision_deadline=${req.decision_deadline}, budget_usd=${req.budget_usd}, objective=${req.objective}, secondary=${req.secondary_metric} ${req.secondary_operator} ${req.secondary_limit_pct}%.`,
      `Evidence JSON:`,
      evidenceJson,
    ].join('\n\n');

    let output = await callModel(initialPrompt, 'agent_planning');
    let validation = this.validator.validate(req, output);

    // Repair loop (max 2 retries) if deterministic constraint check detects errors
    for (let attempt = 1; attempt <= 2 && !validation.valid; attempt++) {
      const repairPrompt = [
        `Your previous JSON output for ${req.case_id} failed deterministic validation:`,
        validation.errors.map((e, i) => `${i + 1}. ${e}`).join('\n'),
        `Fix ALL listed errors strictly using only the supplied evidence JSON below and return the corrected full JSON object.`,
        `Previous JSON:\n${JSON.stringify(output)}`,
        `Evidence JSON:\n${evidenceJson}`,
      ].join('\n\n');

      output = await callModel(repairPrompt, 'agent_tool_turn');
      validation = this.validator.validate(req, output);
    }

    return {
      case_id: req.case_id,
      campaign_id: req.campaign_id,
      as_of: req.as_of,
      model,
      tool_calls: evidence.toolCalls,
      creative_inspections: inspectionTrace,
      token_usage: tokenUsage,
      validation_passed: validation.valid,
      validation_errors: validation.errors,
      output,
      duration_ms: Date.now() - startMs,
    };
  }

  /**
   * Executes retrieval + deterministic analytics + validator sanity check without calling Gemini API.
   * Used for --dry-run verification when GEMINI_API_KEY is absent.
   */
  dryRunCase(req: MarketingRequest): {
    evidence: GatheredCaseEvidence;
    baselineRecord: CaseOutputRecord;
    validation: ReturnType<DecisionValidator['validate']>;
  } {
    const evidence = this.gatherCaseEvidence(req);

    const allocations = evidence.baselineAllocations.map((b) => ({
      ad_variant_id: b.ad_variant_id,
      scope: { scope_id: b.scope_id },
      allocation_usd: b.allocation_usd,
    }));
    const allocSum = round2(allocations.reduce((a, b) => a + b.allocation_usd, 0));

    const decisionMetrics = evidence.placements.map((p) => ({
      ad_variant_id: p.ad_id,
      scope: { scope_id: p.scope_id },
      spend_usd: p.spend_usd,
      qualifying_outcomes: p.qualifying_outcomes,
      primary: {
        name: req.objective,
        value: p.primary_value,
        unit: p.primary_unit,
        status: p.primary_status,
      },
      secondary: {
        name: req.secondary_metric,
        value: p.secondary_value,
        unit: 'percent',
        status: p.secondary_status,
        operator: req.secondary_operator,
        limit: req.secondary_limit_pct,
        meets_limit: p.secondary_meets_limit,
        numerator: p.secondary_numerator,
        denominator: p.secondary_denominator,
      },
    }));

    const refs = [{ source_id: req.case_id, detail: `Dry-run baseline for ${req.campaign_id}` }];
    if (evidence.brief) {
      refs.push({ source_id: req.campaign_id, detail: `Brief: ${evidence.brief.title}` });
    }

    const baselineRecord: CaseOutputRecord = {
      case_id: req.case_id,
      allocations_json: allocations,
      unallocated_budget_usd: round2(Math.max(0, req.budget_usd - allocSum)),
      decision_metrics_json: decisionMetrics,
      creative_recommendations_json: [],
      comparisons_json: evidence.abTests.map((ab) => ({
        status: 'analyzed' as const,
        comparison_id: ab.comparison_id,
        arms: ab.arms.map((a) => a.arm_id),
        varied: Array.from(new Set(ab.arms.map((a) => a.changed_element).filter(Boolean))),
        held_fixed: Array.from(new Set(ab.arms.map((a) => a.held_fixed).filter(Boolean))),
        finding: ab.summary_note,
      })),
      evidence_refs_json: refs,
      rationale: 'Dry-run deterministic retrieval check (Gemini API not invoked).',
    };

    const validation = this.validator.validate(req, baselineRecord);
    return { evidence, baselineRecord, validation };
  }

  async runBatch(
    requests: MarketingRequest[],
    options: AgentRunOptions = {}
  ): Promise<{ records: CaseOutputRecord[]; traces: CaseTrace[]; tokenUsage: TokenUsageEntry[] }> {
    const model = options.model ?? DEFAULT_GEMINI_MODEL;
    const concurrency = Math.max(1, options.concurrency ?? Number(process.env.AGENT_CONCURRENCY || 4));
    const tracesDir = options.tracesDir ?? path.resolve(process.cwd(), 'code', 'evaluation', 'traces');
    const checkpointPath =
      options.checkpointPath ?? path.resolve(process.cwd(), 'code', '.cache', 'checkpoint.jsonl');
    const inspectCreatives = options.inspectCreatives ?? true;

    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });

    const completedMap = new Map<string, CaseTrace>();
    if (options.resume && fs.existsSync(checkpointPath)) {
      const lines = fs.readFileSync(checkpointPath, 'utf-8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const trace = JSON.parse(line) as CaseTrace;
          if (trace.case_id && trace.output) {
            completedMap.set(trace.case_id, trace);
          }
        } catch {
          // Skip malformed checkpoint line
        }
      }
    } else if (!options.resume && fs.existsSync(checkpointPath)) {
      fs.writeFileSync(checkpointPath, '', 'utf-8');
    }

    const pending = requests.filter((r) => !completedMap.has(r.case_id));
    let completedCount = completedMap.size;
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= pending.length) break;
        const req = pending[idx];
        const trace = await this.solveCase(req, model, inspectCreatives);
        completedMap.set(req.case_id, trace);
        fs.appendFileSync(checkpointPath, JSON.stringify(trace) + '\n', 'utf-8');
        fs.writeFileSync(
          path.join(tracesDir, `${req.case_id}.json`),
          JSON.stringify(trace, null, 2),
          'utf-8'
        );
        completedCount++;
        options.onCaseComplete?.(completedCount, requests.length, trace);
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker());
    await Promise.all(workers);

    const traces: CaseTrace[] = [];
    const records: CaseOutputRecord[] = [];
    const tokenUsage: TokenUsageEntry[] = [];

    for (const req of requests) {
      const trace = completedMap.get(req.case_id);
      if (!trace) {
        throw new Error(`Missing completed trace for ${req.case_id}`);
      }
      // Ensure trace file exists even for resumed items
      const traceFile = path.join(tracesDir, `${req.case_id}.json`);
      if (!fs.existsSync(traceFile)) {
        fs.writeFileSync(traceFile, JSON.stringify(trace, null, 2), 'utf-8');
      }
      traces.push(trace);
      records.push(trace.output);
      tokenUsage.push(...trace.token_usage);
    }

    return { records, traces, tokenUsage };
  }
}
