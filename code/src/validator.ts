import type { DatasetStore } from './db.js';
import type { RetrievalTools } from './tools.js';
import { checkSecondaryLimit, isOutcomeSettled, isSecondarySettled, round2 } from './analytics.js';
import type { CaseOutputRecord, MarketingRequest } from './types.js';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export class DecisionValidator {
  constructor(
    private readonly store: DatasetStore,
    private readonly tools: RetrievalTools
  ) {}

  sourceIdExists(sourceId: string): boolean {
    if (!sourceId) return false;
    if (sourceId.startsWith('case_')) {
      return (
        this.store.requests.some((r) => r.case_id === sourceId) ||
        this.store.sampleRequests.some((r) => r.case_id === sourceId)
      );
    }
    if (sourceId.startsWith('campaign_')) {
      return this.store.briefsByCampaignId.has(sourceId);
    }
    if (sourceId.startsWith('brief_')) {
      const cid = sourceId.replace(/^brief_/, '');
      return this.store.briefsByCampaignId.has(cid);
    }
    if (sourceId.startsWith('scope_')) return this.store.scopesById.has(sourceId);
    if (sourceId.startsWith('ad-limit_')) return this.store.adLimitsById.has(sourceId);
    if (sourceId.startsWith('ad_')) return this.store.adsById.has(sourceId);
    if (sourceId.startsWith('delivery_')) return this.store.deliveriesById.has(sourceId);
    if (sourceId.startsWith('outcome-report_')) return this.store.outcomeReportsById.has(sourceId);
    if (sourceId.startsWith('secondary-report_')) return this.store.secondaryReportsById.has(sourceId);
    if (sourceId.startsWith('ab-test_')) return this.store.abTestsByComparisonId.has(sourceId);
    if (sourceId.startsWith('video-segment_')) return this.store.videoSegmentsById.has(sourceId);
    // Allow brief filenames if cited
    for (const brief of this.store.briefsByCampaignId.values()) {
      if (brief.file_name === sourceId || brief.file_name.replace('.md', '') === sourceId) {
        return true;
      }
    }
    return false;
  }

  validate(req: MarketingRequest, record: CaseOutputRecord): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (record.case_id !== req.case_id) {
      errors.push(`case_id mismatch: expected ${req.case_id}, got ${record.case_id}`);
    }

    // 1. Budget reconciliation
    let totalAlloc = 0;
    const scopeAllocTotals = new Map<string, number>();
    const adAllocTotals = new Map<string, number>();
    const caseScopes = new Map(this.tools.get_case_scopes(req.case_id).map((s) => [s.scope_id, s]));

    if (!Array.isArray(record.allocations_json)) {
      errors.push('allocations_json must be an array');
    } else {
      for (const alloc of record.allocations_json) {
        if (typeof alloc.allocation_usd !== 'number' || Number.isNaN(alloc.allocation_usd)) {
          errors.push(`Invalid allocation_usd for ${alloc.ad_variant_id}`);
          continue;
        }
        if (alloc.allocation_usd < 0) {
          errors.push(`Negative allocation_usd (${alloc.allocation_usd}) for ${alloc.ad_variant_id}`);
        }
        if (alloc.allocation_usd === 0) {
          warnings.push(`Zero-dollar allocation entry for ${alloc.ad_variant_id} in ${alloc.scope?.scope_id}; prefer omitting zero entries.`);
        }
        totalAlloc += alloc.allocation_usd;

        const scopeId = alloc.scope?.scope_id;
        const scope = scopeId ? caseScopes.get(scopeId) : undefined;
        if (!scope) {
          errors.push(`Scope ${scopeId} does not belong to case ${req.case_id}`);
        } else {
          if (scope.eligible !== 1) {
            errors.push(`Allocated to ineligible scope ${scopeId} (eligible=${scope.eligible})`);
          }
          scopeAllocTotals.set(scopeId, (scopeAllocTotals.get(scopeId) ?? 0) + alloc.allocation_usd);

          const ad = this.store.adsById.get(alloc.ad_variant_id);
          if (!ad) {
            errors.push(`Unknown ad_variant_id ${alloc.ad_variant_id}`);
          } else {
            if (ad.campaign_id !== req.campaign_id) {
              errors.push(`Ad ${alloc.ad_variant_id} belongs to ${ad.campaign_id}, not ${req.campaign_id}`);
            }
            if (ad.ad_source !== 'campaign') {
              errors.push(`Cannot allocate budget to peer ad ${alloc.ad_variant_id}`);
            }
          }

          adAllocTotals.set(alloc.ad_variant_id, (adAllocTotals.get(alloc.ad_variant_id) ?? 0) + alloc.allocation_usd);

          // Check ad-specific limit at as_of
          const limits = this.tools.get_ad_spending_limits(scopeId, req.as_of, alloc.ad_variant_id);
          const effLim = limits.effectiveByAd.get(alloc.ad_variant_id);
          if (effLim && effLim.max_spend_usd !== null && alloc.allocation_usd > effLim.max_spend_usd + 0.01) {
            errors.push(
              `Allocation $${alloc.allocation_usd} for (${alloc.ad_variant_id}, ${scopeId}) exceeds effective ad_limit $${effLim.max_spend_usd} (${effLim.limit_id})`
            );
          }

          // Check delivery performance & secondary constraint for allocated placement
          const perfRows = this.tools
            .get_ad_performance(req.case_id, req.as_of, true)
            .filter((p) => p.delivery.scope_id === scopeId && p.delivery.ad_id === alloc.ad_variant_id);

          const isFixedBookingCase =
            req.question.includes('Book at most one complete block') ||
            req.question.includes('The reservations are full-budget alternatives') ||
            req.question.includes('signed media plan offers three fixed booking options');

          if (perfRows.length === 0 && !isFixedBookingCase) {
            errors.push(`No delivery evidence at cutoff ${req.as_of} for allocated (${alloc.ad_variant_id}, ${scopeId})`);
          } else if (perfRows.length > 0 && !isFixedBookingCase) {
            // Verify secondary metric
            let secNum = 0;
            let secDen = 0;
            let allSettled = true;
            let anyReport = false;
            for (const row of perfRows) {
              const sc = this.tools
                .get_secondary_reports(row.delivery.delivery_id, req.as_of)
                .latestByMetric.get(req.secondary_metric);
              if (!sc) {
                allSettled = false;
              } else {
                anyReport = true;
                if (isSecondarySettled(sc, req.as_of)) {
                  secNum += sc.numerator!;
                  secDen += sc.denominator!;
                } else {
                  allSettled = false;
                }
              }
            }

            // Special partial-cohort exception only if question explicitly defines adjudicated cohort
            const hasExplicitPartialCohortRule = req.question.includes('adjudicated');
            if (!anyReport || (!allSettled && !hasExplicitPartialCohortRule)) {
              errors.push(
                `Allocated (${alloc.ad_variant_id}, ${scopeId}) has pending/unavailable secondary metric ${req.secondary_metric} at cutoff ${req.as_of}`
              );
            } else if (allSettled && secDen > 0) {
              const rate = round2((secNum / secDen) * 100);
              const passes = checkSecondaryLimit(rate, req.secondary_operator, req.secondary_limit_pct);
              if (passes === false) {
                errors.push(
                  `Allocated (${alloc.ad_variant_id}, ${scopeId}) fails secondary limit: ${rate}% (must be ${req.secondary_operator} ${req.secondary_limit_pct}%)`
                );
              }
            }

            // Verify outcome reports settled
            let ocTotal = 0;
            let ocSettled = true;
            let hasOc = false;
            for (const row of perfRows) {
              const oc = this.tools
                .get_outcome_reports(row.delivery.delivery_id, req.as_of)
                .latestByEvent.get(req.success_event);
              if (!oc) {
                ocSettled = false;
              } else {
                hasOc = true;
                if (isOutcomeSettled(oc, req.as_of)) {
                  ocTotal += oc.count!;
                } else {
                  ocSettled = false;
                }
              }
            }
            if (!hasOc || !ocSettled) {
              errors.push(`Allocated (${alloc.ad_variant_id}, ${scopeId}) has unsettled outcome report at ${req.as_of}`);
            } else if (req.objective === 'cost_per_outcome' && ocTotal <= 0) {
              errors.push(`Allocated (${alloc.ad_variant_id}, ${scopeId}) has 0 qualifying outcomes for cost_per_outcome`);
            }
          }
        }
      }
    }

    for (const [scopeId, sum] of scopeAllocTotals.entries()) {
      const scope = caseScopes.get(scopeId);
      if (scope && scope.max_spend_usd !== null && sum > scope.max_spend_usd + 0.01) {
        errors.push(`Total allocation $${sum} in ${scopeId} exceeds scope max_spend_usd $${scope.max_spend_usd}`);
      }
    }

    if (typeof record.unallocated_budget_usd !== 'number' || record.unallocated_budget_usd < -0.01) {
      errors.push(`Invalid unallocated_budget_usd: ${record.unallocated_budget_usd}`);
    }
    const reconciled = round2(totalAlloc + record.unallocated_budget_usd);
    if (Math.abs(reconciled - req.budget_usd) > 0.02) {
      errors.push(
        `Budget mismatch: allocations ($${totalAlloc}) + unallocated ($${record.unallocated_budget_usd}) = $${reconciled} != budget_usd ($${req.budget_usd})`
      );
    }
    if (totalAlloc > req.budget_usd + 0.02) {
      errors.push(`Total allocation $${totalAlloc} exceeds budget_usd $${req.budget_usd}`);
    }

    // 2. Shared cap check if mentioned in question
    const sharedCapMatch = req.question.match(
      /shared cap covers (ad_\d+) and (ad_\d+) together[\s\S]*?effective on (\d{4}-\d{2}-\d{2}) is \$(\d+(?:\.\d+)?)/i
    );
    if (sharedCapMatch) {
      const [, adA, adB, effDate, capStr] = sharedCapMatch;
      if (effDate <= req.as_of) {
        const capVal = Number(capStr);
        const combined = (adAllocTotals.get(adA) ?? 0) + (adAllocTotals.get(adB) ?? 0);
        if (combined > capVal + 0.01) {
          errors.push(`Combined allocation $${combined} for (${adA}, ${adB}) exceeds shared cap $${capVal}`);
        }
      }
    }

    // 3. Decision metrics checks
    if (!Array.isArray(record.decision_metrics_json)) {
      errors.push('decision_metrics_json must be an array');
    } else {
      for (const dm of record.decision_metrics_json) {
        if (!dm.primary || !dm.secondary) {
          errors.push(`decision_metrics_json item for ${dm.ad_variant_id} missing primary or secondary`);
          continue;
        }
        if (dm.secondary.status === 'confirmed' && dm.secondary.value !== null) {
          const expectedPass = checkSecondaryLimit(
            dm.secondary.value,
            dm.secondary.operator ?? req.secondary_operator,
            dm.secondary.limit ?? req.secondary_limit_pct
          );
          if (dm.secondary.meets_limit !== expectedPass) {
            errors.push(
              `decision_metrics_json secondary meets_limit mismatch for (${dm.ad_variant_id}, ${dm.scope?.scope_id}): value=${dm.secondary.value}, expected=${expectedPass}, got=${dm.secondary.meets_limit}`
            );
          }
        }
      }
    }

    // 4. Evidence refs check
    if (!Array.isArray(record.evidence_refs_json) || record.evidence_refs_json.length === 0) {
      errors.push('evidence_refs_json must be a non-empty array');
    } else {
      for (const ref of record.evidence_refs_json) {
        if (!this.sourceIdExists(ref.source_id)) {
          errors.push(`Unsupported/non-existent evidence_refs_json source_id: ${ref.source_id}`);
        }
      }
    }

    // 5. Comparisons & Creative checks
    if (!Array.isArray(record.creative_recommendations_json)) {
      errors.push('creative_recommendations_json must be an array');
    }
    if (!Array.isArray(record.comparisons_json)) {
      errors.push('comparisons_json must be an array');
    } else {
      for (const comp of record.comparisons_json) {
        if (comp.status === 'analyzed') {
          if (!comp.comparison_id || !this.store.abTestsByComparisonId.has(comp.comparison_id)) {
            errors.push(`Analyzed comparison references unknown comparison_id: ${comp.comparison_id}`);
          }
        } else if (comp.status === 'proposed') {
          if (comp.comparison_id !== null) {
            errors.push(`Proposed comparison must have comparison_id: null (got ${comp.comparison_id})`);
          }
        }
      }
    }

    if (!record.rationale || typeof record.rationale !== 'string' || record.rationale.trim().length < 10) {
      errors.push('rationale must be a clear non-empty explanation');
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }
}
