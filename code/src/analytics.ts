import type { DatasetStore } from './db.js';
import type { RetrievalTools } from './tools.js';
import type {
  AdLimit,
  AnalyzedAbArm,
  AnalyzedAbTest,
  MarketingRequest,
  MetricStatus,
  OutcomeReport,
  PlacementMetrics,
  SecondaryOperator,
  SecondaryReport,
  VideoSegmentMetric,
} from './types.js';

export function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export function checkSecondaryLimit(
  valuePct: number | null,
  operator: SecondaryOperator,
  limitPct: number
): boolean | null {
  if (valuePct === null || Number.isNaN(valuePct)) return null;
  if (operator === '<=') return valuePct <= limitPct + 1e-9;
  return valuePct >= limitPct - 1e-9;
}

export function isOutcomeSettled(report: OutcomeReport | undefined, asOf: string): boolean {
  if (!report) return false;
  if (report.count === null) return false;
  if (report.settles_on && report.settles_on > asOf) return false;
  return true;
}

export function isSecondarySettled(report: SecondaryReport | undefined, asOf: string): boolean {
  if (!report) return false;
  if (report.numerator === null || report.denominator === null || report.denominator <= 0) return false;
  if (report.settles_on && report.settles_on > asOf) return false;
  return true;
}

export class AnalyticsEngine {
  constructor(
    private readonly store: DatasetStore,
    private readonly tools: RetrievalTools
  ) {}

  analyzeCasePlacements(req: MarketingRequest): {
    placements: PlacementMetrics[];
    extraSecondaryMetricsByPlacement: Map<string, SecondaryReport[]>;
    abTests: AnalyzedAbTest[];
    referencedDeliveries: string[];
  } {
    const scopes = this.tools.get_case_scopes(req.case_id);
    const perfRows = this.tools.get_ad_performance(req.case_id, req.as_of, true);

    // Group deliveries by (ad_id, scope_id)
    const grouped = new Map<string, typeof perfRows>();
    for (const row of perfRows) {
      const key = `${row.delivery.ad_id}::${row.delivery.scope_id}`;
      const list = grouped.get(key) ?? [];
      list.push(row);
      grouped.set(key, list);
    }

    const placements: PlacementMetrics[] = [];
    const extraSecondaryMetricsByPlacement = new Map<string, SecondaryReport[]>();

    for (const scope of scopes) {
      const limitsInfo = this.tools.get_ad_spending_limits(scope.scope_id, req.as_of);
      const scopeDeliveries = perfRows.filter((r) => r.delivery.scope_id === scope.scope_id);
      const adIds = Array.from(new Set(scopeDeliveries.map((r) => r.delivery.ad_id))).sort();

      for (const adId of adIds) {
        const key = `${adId}::${scope.scope_id}`;
        const rows = grouped.get(key) ?? [];
        const deliveries = rows.map((r) => r.delivery);

        const spendUsd = round2(deliveries.reduce((acc, d) => acc + d.spend_usd, 0));
        const impressions = deliveries.reduce((acc, d) => acc + d.impressions, 0);
        const clicks = deliveries.reduce((acc, d) => acc + d.clicks, 0);
        const interactions = deliveries.reduce((acc, d) => acc + d.interactions, 0);
        const hasVideoStarts = deliveries.some((d) => d.video_starts !== null);
        const videoStarts = hasVideoStarts
          ? deliveries.reduce((acc, d) => acc + (d.video_starts ?? 0), 0)
          : null;

        const funnelCounts: Record<string, number | null> = {};
        const outcomeReportsUsed: OutcomeReport[] = [];
        const allVisibleOutcomeReports: OutcomeReport[] = [];
        const secondaryReportsUsed: SecondaryReport[] = [];
        const allVisibleSecondaryReports: SecondaryReport[] = [];
        const extraSec: SecondaryReport[] = [];
        const videoSegments: VideoSegmentMetric[] = [];

        let totalOutcomes = 0;
        let hasAnyOutcomeReport = false;
        let anyOutcomePending = false;
        let allOutcomesConfirmed = true;

        let totalSecNum = 0;
        let totalSecDen = 0;
        let hasAnySecReport = false;
        let anySecPending = false;
        let allSecConfirmed = true;
        let expectedSettlesOn: string | null = null;

        for (const d of deliveries) {
          const oc = this.tools.get_outcome_reports(d.delivery_id, req.as_of);
          allVisibleOutcomeReports.push(...oc.allVisible);

          for (const [ev, rep] of oc.latestByEvent.entries()) {
            if (rep.stage === 'funnel') {
              funnelCounts[ev] = (funnelCounts[ev] ?? 0) + (rep.count ?? 0);
            }
          }

          const targetOutcome = oc.latestByEvent.get(req.success_event);
          if (targetOutcome) {
            hasAnyOutcomeReport = true;
            outcomeReportsUsed.push(targetOutcome);
            if (isOutcomeSettled(targetOutcome, req.as_of)) {
              totalOutcomes += targetOutcome.count!;
            } else {
              allOutcomesConfirmed = false;
              anyOutcomePending = true;
            }
          } else {
            allOutcomesConfirmed = false;
          }

          const sc = this.tools.get_secondary_reports(d.delivery_id, req.as_of);
          allVisibleSecondaryReports.push(...sc.allVisible);
          for (const rep of sc.latestByMetric.values()) {
            if (rep.metric !== req.secondary_metric) {
              extraSec.push(rep);
            }
          }

          const targetSec = sc.latestByMetric.get(req.secondary_metric);
          if (targetSec) {
            hasAnySecReport = true;
            secondaryReportsUsed.push(targetSec);
            if (isSecondarySettled(targetSec, req.as_of)) {
              totalSecNum += targetSec.numerator!;
              totalSecDen += targetSec.denominator!;
            } else {
              allSecConfirmed = false;
              if (targetSec.settles_on && targetSec.settles_on > req.as_of) {
                anySecPending = true;
                expectedSettlesOn = targetSec.settles_on;
              } else if (targetSec.numerator === null) {
                anySecPending = true;
                expectedSettlesOn = targetSec.settles_on ?? expectedSettlesOn;
              }
            }
          } else {
            allSecConfirmed = false;
          }

          videoSegments.push(...this.tools.get_video_segments(d.delivery_id, req.as_of));
        }

        if (extraSec.length > 0) {
          extraSecondaryMetricsByPlacement.set(key, extraSec);
        }

        const qualifyingOutcomes = hasAnyOutcomeReport && allOutcomesConfirmed ? totalOutcomes : null;
        let primaryStatus: MetricStatus = 'unavailable';
        if (hasAnyOutcomeReport) {
          if (allOutcomesConfirmed) primaryStatus = 'confirmed';
          else if (anyOutcomePending) primaryStatus = 'pending';
        }

        let primaryValue: number | null = null;
        const primaryUnit: 'USD' | 'count' = req.objective === 'max_confirmed_outcomes' ? 'count' : 'USD';
        if (qualifyingOutcomes !== null && primaryStatus === 'confirmed') {
          if (req.objective === 'cost_per_outcome') {
            if (qualifyingOutcomes > 0) {
              primaryValue = round2(spendUsd / qualifyingOutcomes);
            } else {
              primaryStatus = 'unavailable';
            }
          } else if (req.objective === 'max_confirmed_outcomes') {
            primaryValue = qualifyingOutcomes;
          } else if (req.objective === 'net_value') {
            const unitVal = req.outcome_value_usd ?? 0;
            const incCost = req.incentive_cost_usd ?? 0;
            primaryValue = round2(qualifyingOutcomes * (unitVal - incCost) - spendUsd);
          }
        }

        let secondaryStatus: MetricStatus = 'unavailable';
        let secondaryValue: number | null = null;
        let secondaryNum: number | null = null;
        let secondaryDen: number | null = null;

        if (hasAnySecReport) {
          if (allSecConfirmed && totalSecDen > 0) {
            secondaryStatus = 'confirmed';
            secondaryNum = totalSecNum;
            secondaryDen = totalSecDen;
            secondaryValue = round2((totalSecNum / totalSecDen) * 100);
          } else if (anySecPending) {
            secondaryStatus = 'pending';
          }
        }

        const effectiveAdLimit: AdLimit | null = limitsInfo.effectiveByAd.get(adId) ?? null;
        const allVisibleAdLimits = limitsInfo.allVisible.filter((l) => l.ad_id === adId);

        const scopeEligible = scope.eligible === 1;
        let effectiveCap: number | null = null;
        if (!scopeEligible) {
          effectiveCap = 0;
        } else {
          const caps: number[] = [];
          if (scope.max_spend_usd !== null) caps.push(scope.max_spend_usd);
          if (effectiveAdLimit && effectiveAdLimit.max_spend_usd !== null) {
            caps.push(effectiveAdLimit.max_spend_usd);
          }
          effectiveCap = caps.length > 0 ? Math.min(...caps) : null;
        }

        placements.push({
          ad_id: adId,
          scope_id: scope.scope_id,
          region: scope.region,
          audience: scope.audience,
          channel: scope.channel,
          os: scope.os,
          language: scope.language,
          scope_eligible: scopeEligible,
          scope_max_spend_usd: scope.max_spend_usd,
          effective_ad_limit: effectiveAdLimit,
          all_visible_ad_limits: allVisibleAdLimits,
          effective_cap_usd: effectiveCap,
          delivery_ids: deliveries.map((d) => d.delivery_id),
          deliveries,
          spend_usd: spendUsd,
          impressions,
          clicks,
          interactions,
          video_starts: videoStarts,
          funnel_counts: funnelCounts,
          outcome_reports_used: outcomeReportsUsed,
          all_visible_outcome_reports: allVisibleOutcomeReports,
          qualifying_outcomes: qualifyingOutcomes,
          primary_status: primaryStatus,
          primary_value: primaryValue,
          primary_unit: primaryUnit,
          secondary_reports_used: secondaryReportsUsed,
          all_visible_secondary_reports: allVisibleSecondaryReports,
          secondary_numerator: secondaryNum,
          secondary_denominator: secondaryDen,
          secondary_value: secondaryValue,
          secondary_status: secondaryStatus,
          secondary_meets_limit: checkSecondaryLimit(
            secondaryValue,
            req.secondary_operator,
            req.secondary_limit_pct
          ),
          secondary_expected_settles_on: expectedSettlesOn,
          video_segments: videoSegments,
        });
      }
    }

    // Analyze completed A/B tests visible at as_of
    const abMap = this.tools.get_completed_ab_tests(req.case_id, req.as_of);
    const abTests: AnalyzedAbTest[] = [];

    for (const [comparisonId, rows] of abMap.entries()) {
      const byArm = new Map<string, typeof rows>();
      for (const r of rows) {
        const list = byArm.get(r.arm_id) ?? [];
        list.push(r);
        byArm.set(r.arm_id, list);
      }

      const arms: AnalyzedAbArm[] = [];
      for (const [armId, armRows] of byArm.entries()) {
        const deliveryIds = armRows.map((r) => r.delivery_id);
        const assignmentMethod = armRows.map((r) => r.assignment_method).join(' | ');
        const changedElement = armRows[0]?.changed_element ?? '';
        const heldFixed = armRows[0]?.held_fixed ?? '';

        const delivs = deliveryIds
          .map((id) => this.store.deliveriesById.get(id))
          .filter((d): d is NonNullable<typeof d> => Boolean(d))
          .filter((d) => d.delivery_date <= req.as_of);

        const adId = delivs[0]?.ad_id ?? '';
        const scopeId = delivs[0]?.scope_id ?? '';
        const spendUsd = round2(delivs.reduce((a, d) => a + d.spend_usd, 0));

        // Check pooling warnings in assignment_method
        const lowerAssign = assignmentMethod.toLowerCase();
        const poolingBlocked =
          lowerAssign.includes('no cross-list') ||
          lowerAssign.includes('repeat shoppers') ||
          lowerAssign.includes('still open') ||
          lowerAssign.includes('cannot be pooled') ||
          lowerAssign.includes('incompatible') ||
          lowerAssign.includes('contaminated') ||
          lowerAssign.includes('duplicate');

        let outcomesSum = 0;
        let outcomesOk = delivs.length > 0;
        let outcomesPending = false;
        const ocIds: string[] = [];

        let secNum = 0;
        let secDen = 0;
        let secOk = delivs.length > 0;
        let secPending = false;
        const secIds: string[] = [];

        for (const d of delivs) {
          const oc = this.tools.get_outcome_reports(d.delivery_id, req.as_of).latestByEvent.get(req.success_event);
          if (oc) {
            ocIds.push(oc.report_id);
            if (isOutcomeSettled(oc, req.as_of)) {
              outcomesSum += oc.count!;
            } else {
              outcomesOk = false;
              outcomesPending = true;
            }
          } else {
            outcomesOk = false;
          }

          const sc = this.tools.get_secondary_reports(d.delivery_id, req.as_of).latestByMetric.get(req.secondary_metric);
          if (sc) {
            secIds.push(sc.report_id);
            if (isSecondarySettled(sc, req.as_of)) {
              secNum += sc.numerator!;
              secDen += sc.denominator!;
            } else {
              secOk = false;
              if (sc.settles_on && sc.settles_on > req.as_of) secPending = true;
              else if (sc.numerator === null) secPending = true;
            }
          } else {
            secOk = false;
          }
        }

        const primaryStatus: MetricStatus = outcomesOk ? 'confirmed' : outcomesPending ? 'pending' : 'unavailable';
        let primaryValue: number | null = null;
        if (outcomesOk) {
          if (req.objective === 'cost_per_outcome') {
            primaryValue = outcomesSum > 0 ? round2(spendUsd / outcomesSum) : null;
          } else if (req.objective === 'max_confirmed_outcomes') {
            primaryValue = outcomesSum;
          } else if (req.objective === 'net_value') {
            const unitVal = req.outcome_value_usd ?? 0;
            const incCost = req.incentive_cost_usd ?? 0;
            primaryValue = round2(outcomesSum * (unitVal - incCost) - spendUsd);
          }
        }

        const secondaryStatus: MetricStatus = secOk && secDen > 0 ? 'confirmed' : secPending ? 'pending' : 'unavailable';
        const secondaryValue = secOk && secDen > 0 ? round2((secNum / secDen) * 100) : null;

        arms.push({
          arm_id: armId,
          ad_id: adId,
          scope_id: scopeId,
          delivery_ids: deliveryIds,
          assignment_method: assignmentMethod,
          changed_element: changedElement,
          held_fixed: heldFixed,
          spend_usd: spendUsd,
          qualifying_outcomes: outcomesOk ? outcomesSum : null,
          primary_value: primaryValue,
          primary_status: primaryStatus,
          secondary_numerator: secOk ? secNum : null,
          secondary_denominator: secOk ? secDen : null,
          secondary_value: secondaryValue,
          secondary_status: secondaryStatus,
          secondary_meets_limit: checkSecondaryLimit(secondaryValue, req.secondary_operator, req.secondary_limit_pct),
          outcome_report_ids: ocIds,
          secondary_report_ids: secIds,
          can_pool_deliveries: !poolingBlocked,
          pooling_note: poolingBlocked
            ? 'Check assignment_method carefully: cross-delivery pooling may be invalid or pending.'
            : deliveryIds.length > 1
              ? 'Deliveries share mutually exclusive randomized assignment and distinct keys.'
              : 'Single delivery arm.',
        });
      }

      abTests.push({
        comparison_id: comparisonId,
        reported_on: rows[0]?.reported_on ?? '',
        arms,
        summary_note: arms.some((a) => !a.can_pool_deliveries)
          ? 'Caution: at least one arm has pooling/settlement caveats in assignment_method.'
          : 'Randomized assignment across arms.',
      });
    }

    const referencedDeliveries = Array.from(new Set(req.question.match(/delivery_\d+/g) ?? []));

    return { placements, extraSecondaryMetricsByPlacement, abTests, referencedDeliveries };
  }

  /**
   * Computes a conservative deterministic baseline allocation using only SQLite caps & confirmed passing placements.
   * Note: Cases with special question-text constraints (e.g., signed contribution terms, whole-block bookings,
   * creative placement restrictions, shared ad caps, min outcome thresholds, or secondary audit floors)
   * are further refined/enforced by Gemini reasoning + structured constraint parsing.
   */
  suggestBaselineAllocations(
    req: MarketingRequest,
    placements: PlacementMetrics[]
  ): Array<{ ad_variant_id: string; scope_id: string; allocation_usd: number; reason: string }> {
    const eligiblePassing = placements.filter(
      (p) =>
        p.scope_eligible &&
        (p.effective_cap_usd === null || p.effective_cap_usd > 0) &&
        p.primary_status === 'confirmed' &&
        p.primary_value !== null &&
        p.secondary_status === 'confirmed' &&
        p.secondary_meets_limit === true &&
        (req.objective !== 'net_value' || p.primary_value > 0)
    );

    if (eligiblePassing.length === 0 || req.budget_usd <= 0) return [];

    // Best ad per scope
    const bestPerScope = new Map<string, PlacementMetrics>();
    for (const p of eligiblePassing) {
      const existing = bestPerScope.get(p.scope_id);
      if (!existing) {
        bestPerScope.set(p.scope_id, p);
      } else {
        const isBetter =
          req.objective === 'cost_per_outcome'
            ? p.primary_value! < existing.primary_value!
            : p.primary_value! > existing.primary_value!;
        if (isBetter) bestPerScope.set(p.scope_id, p);
      }
    }

    // Rank scopes by efficiency (cost_per_outcome asc, or net_value/spend desc, or outcomes/spend desc)
    const ranked = Array.from(bestPerScope.values()).sort((a, b) => {
      if (req.objective === 'cost_per_outcome') {
        return a.primary_value! - b.primary_value!;
      }
      const aRatio = a.spend_usd > 0 ? a.primary_value! / a.spend_usd : a.primary_value!;
      const bRatio = b.spend_usd > 0 ? b.primary_value! / b.spend_usd : b.primary_value!;
      return bRatio - aRatio;
    });

    // Parse optional shared cap across two ads from question text
    let sharedCapAds: [string, string] | null = null;
    let sharedCapLimit: number | null = null;
    const sharedCapMatch = req.question.match(
      /shared cap covers (ad_\d+) and (ad_\d+) together[\s\S]*?effective on (\d{4}-\d{2}-\d{2}) is \$(\d+(?:\.\d+)?)/i
    );
    if (sharedCapMatch) {
      const [, adA, adB, effDate, capStr] = sharedCapMatch;
      if (effDate <= req.as_of) {
        sharedCapAds = [adA, adB];
        sharedCapLimit = Number(capStr);
      }
    }

    let remaining = req.budget_usd;
    const adSpent = new Map<string, number>();
    const allocations: Array<{ ad_variant_id: string; scope_id: string; allocation_usd: number; reason: string }> = [];

    for (const p of ranked) {
      if (remaining <= 0) break;
      let cap = p.effective_cap_usd ?? remaining;
      if (sharedCapAds && sharedCapLimit !== null && sharedCapAds.includes(p.ad_id)) {
        const usedShared = (adSpent.get(sharedCapAds[0]) ?? 0) + (adSpent.get(sharedCapAds[1]) ?? 0);
        cap = Math.min(cap, Math.max(0, round2(sharedCapLimit - usedShared)));
      }
      const amt = Math.min(remaining, cap);
      if (amt > 0) {
        allocations.push({
          ad_variant_id: p.ad_id,
          scope_id: p.scope_id,
          allocation_usd: round2(amt),
          reason: `Confirmed primary=${p.primary_value} ${p.primary_unit}, secondary=${p.secondary_value}% (${req.secondary_operator} ${req.secondary_limit_pct}%)`,
        });
        adSpent.set(p.ad_id, (adSpent.get(p.ad_id) ?? 0) + round2(amt));
        remaining = round2(remaining - amt);
      }
    }

    return allocations;
  }
}
