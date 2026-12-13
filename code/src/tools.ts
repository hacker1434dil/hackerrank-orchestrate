import type { DatasetStore } from './db.js';
import type {
  AbTestRow,
  AdLimit,
  AdRecord,
  CampaignBrief,
  CaseScope,
  DeliveryRecord,
  OutcomeReport,
  SecondaryReport,
  VideoSegmentMetric,
} from './types.js';

export interface AdPerformanceRow {
  delivery: DeliveryRecord;
  ad: AdRecord | null;
  scope: CaseScope | null;
}

export class RetrievalTools {
  constructor(private readonly store: DatasetStore) {}

  get_campaign_brief(campaignId: string): CampaignBrief | null {
    return this.store.briefsByCampaignId.get(campaignId) ?? null;
  }

  get_case_scopes(caseId: string): CaseScope[] {
    return [...(this.store.scopesByCaseId.get(caseId) ?? [])];
  }

  get_ad_performance(caseId: string, asOf: string, includeIneligibleScopes = true): AdPerformanceRow[] {
    const scopes = this.get_case_scopes(caseId);
    const rows: AdPerformanceRow[] = [];

    for (const scope of scopes) {
      if (!includeIneligibleScopes && scope.eligible !== 1) continue;
      const deliveries = this.store.deliveriesByScopeId.get(scope.scope_id) ?? [];
      for (const delivery of deliveries) {
        if (delivery.delivery_date <= asOf) {
          rows.push({
            delivery,
            ad: this.store.adsById.get(delivery.ad_id) ?? null,
            scope,
          });
        }
      }
    }

    rows.sort((a, b) => a.delivery.delivery_id.localeCompare(b.delivery.delivery_id));
    return rows;
  }

  get_delivery_by_id(deliveryId: string, asOf: string): AdPerformanceRow | null {
    const delivery = this.store.deliveriesById.get(deliveryId);
    if (!delivery || delivery.delivery_date > asOf) return null;
    return {
      delivery,
      ad: this.store.adsById.get(delivery.ad_id) ?? null,
      scope: this.store.scopesById.get(delivery.scope_id) ?? null,
    };
  }

  get_outcome_reports(
    deliveryId: string,
    asOf: string,
    eventFilter?: string
  ): { latestByEvent: Map<string, OutcomeReport>; allVisible: OutcomeReport[] } {
    const all = (this.store.outcomeReportsByDeliveryId.get(deliveryId) ?? [])
      .filter((r) => r.reported_on <= asOf && (!eventFilter || r.event === eventFilter))
      .sort((a, b) => {
        if (a.reported_on !== b.reported_on) return a.reported_on.localeCompare(b.reported_on);
        const aSettled = a.count !== null && (!a.settles_on || a.settles_on <= asOf) ? 1 : 0;
        const bSettled = b.count !== null && (!b.settles_on || b.settles_on <= asOf) ? 1 : 0;
        if (aSettled !== bSettled) return aSettled - bSettled;
        return a.report_id.localeCompare(b.report_id);
      });

    const latestByEvent = new Map<string, OutcomeReport>();
    for (const r of all) {
      latestByEvent.set(r.event, r);
    }
    return { latestByEvent, allVisible: all };
  }

  get_secondary_reports(
    deliveryId: string,
    asOf: string,
    metricFilter?: string
  ): { latestByMetric: Map<string, SecondaryReport>; allVisible: SecondaryReport[] } {
    const all = (this.store.secondaryReportsByDeliveryId.get(deliveryId) ?? [])
      .filter((r) => r.reported_on <= asOf && (!metricFilter || r.metric === metricFilter))
      .sort((a, b) => {
        if (a.reported_on !== b.reported_on) return a.reported_on.localeCompare(b.reported_on);
        return a.report_id.localeCompare(b.report_id);
      });

    const latestByMetric = new Map<string, SecondaryReport>();
    for (const r of all) {
      latestByMetric.set(r.metric, r);
    }
    return { latestByMetric, allVisible: all };
  }

  get_ad_spending_limits(
    scopeId: string,
    asOf: string,
    adId?: string
  ): { effectiveByAd: Map<string, AdLimit>; allVisible: AdLimit[] } {
    const visible = (this.store.adLimitsByScopeId.get(scopeId) ?? [])
      .filter((l) => l.reported_on <= asOf && (!adId || l.ad_id === adId))
      .sort((a, b) => {
        if (a.effective_on !== b.effective_on) return a.effective_on.localeCompare(b.effective_on);
        if (a.reported_on !== b.reported_on) return a.reported_on.localeCompare(b.reported_on);
        return a.limit_id.localeCompare(b.limit_id);
      });

    const effectiveByAd = new Map<string, AdLimit>();
    for (const lim of visible) {
      if (lim.effective_on <= asOf) {
        effectiveByAd.set(lim.ad_id, lim);
      }
    }
    return { effectiveByAd, allVisible: visible };
  }

  get_completed_ab_tests(caseId: string, asOf: string): Map<string, AbTestRow[]> {
    const perfRows = this.get_ad_performance(caseId, asOf, true);
    const caseDeliveryIds = new Set(perfRows.map((p) => p.delivery.delivery_id));

    const result = new Map<string, AbTestRow[]>();
    for (const deliveryId of caseDeliveryIds) {
      const abRows = this.store.abTestsByDeliveryId.get(deliveryId) ?? [];
      for (const row of abRows) {
        if (row.reported_on <= asOf && !result.has(row.comparison_id)) {
          const allArmRows = (this.store.abTestsByComparisonId.get(row.comparison_id) ?? [])
            .filter((r) => r.reported_on <= asOf)
            .sort((a, b) => a.arm_id.localeCompare(b.arm_id) || a.delivery_id.localeCompare(b.delivery_id));
          if (allArmRows.length > 0) {
            result.set(row.comparison_id, allArmRows);
          }
        }
      }
    }
    return result;
  }

  get_video_segments(deliveryId: string, asOf: string): VideoSegmentMetric[] {
    return (this.store.videoSegmentsByDeliveryId.get(deliveryId) ?? [])
      .filter((s) => s.reported_on <= asOf)
      .sort((a, b) => a.segment_start_ms - b.segment_start_ms);
  }

  get_peer_performance(
    campaignId: string,
    asOf: string,
    explicitDeliveryIds: string[] = []
  ): Array<{
    delivery: DeliveryRecord;
    ad: AdRecord;
    scope: CaseScope | null;
    outcomeReports: OutcomeReport[];
    secondaryReports: SecondaryReport[];
    videoSegments: VideoSegmentMetric[];
  }> {
    const peerAds = (this.store.adsByCampaignId.get(campaignId) ?? []).filter((a) => a.ad_source === 'peer');
    const peerAdIds = new Set(peerAds.map((a) => a.ad_id));
    const seenDeliveryIds = new Set<string>();
    const results: Array<{
      delivery: DeliveryRecord;
      ad: AdRecord;
      scope: CaseScope | null;
      outcomeReports: OutcomeReport[];
      secondaryReports: SecondaryReport[];
      videoSegments: VideoSegmentMetric[];
    }> = [];

    const addDelivery = (d: DeliveryRecord): void => {
      if (seenDeliveryIds.has(d.delivery_id) || d.delivery_date > asOf) return;
      const ad = this.store.adsById.get(d.ad_id);
      if (!ad) return;
      seenDeliveryIds.add(d.delivery_id);
      results.push({
        delivery: d,
        ad,
        scope: this.store.scopesById.get(d.scope_id) ?? null,
        outcomeReports: this.get_outcome_reports(d.delivery_id, asOf).allVisible,
        secondaryReports: this.get_secondary_reports(d.delivery_id, asOf).allVisible,
        videoSegments: this.get_video_segments(d.delivery_id, asOf),
      });
    };

    for (const did of explicitDeliveryIds) {
      const d = this.store.deliveriesById.get(did);
      if (d) addDelivery(d);
    }

    for (const d of this.store.deliveriesById.values()) {
      if (peerAdIds.has(d.ad_id)) {
        addDelivery(d);
      }
    }

    return results;
  }

  get_campaign_ads(campaignId: string): AdRecord[] {
    return [...(this.store.adsByCampaignId.get(campaignId) ?? [])];
  }
}
