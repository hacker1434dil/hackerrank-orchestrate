export type ObjectiveType = 'cost_per_outcome' | 'max_confirmed_outcomes' | 'net_value';
export type SecondaryOperator = '<=' | '>=';
export type MetricStatus = 'confirmed' | 'pending' | 'unavailable' | 'partial_window' | 'projected';

export interface MarketingRequest {
  case_id: string;
  campaign_id: string;
  question: string;
  as_of: string;
  decision_deadline: string;
  budget_usd: number;
  objective: ObjectiveType;
  success_event: string;
  outcome_value_usd: number | null;
  incentive_cost_usd: number | null;
  secondary_metric: string;
  secondary_operator: SecondaryOperator;
  secondary_limit_pct: number;
}

export interface CampaignBrief {
  campaign_id: string;
  file_name: string;
  title: string;
  raw_markdown: string;
  about: string;
  primary_metric_text: string;
  qualifying_outcome_text: string;
  total_budget_text: string;
  testing_allowance_text: string;
  decision_deadline_text: string;
}

export interface CaseScope {
  scope_id: string;
  case_id: string | null;
  country: string;
  region: string;
  audience: string;
  platform: string;
  channel: string;
  device: string;
  os: string;
  language: string;
  age_band: string;
  eligible: number | null;
  max_spend_usd: number | null;
}

export interface AdRecord {
  ad_id: string;
  campaign_id: string;
  ad_copy: string;
  cta: string;
  media_path: string;
  media_files: string[];
  ad_source: 'campaign' | 'peer';
  brand: string;
}

export interface DeliveryRecord {
  delivery_id: string;
  scope_id: string;
  delivery_date: string;
  impressions: number;
  clicks: number;
  interactions: number;
  video_starts: number | null;
  spend_usd: number;
  ad_id: string;
}

export interface OutcomeReport {
  report_id: string;
  delivery_id: string;
  event: string;
  stage: 'funnel' | 'outcome';
  count: number | null;
  reported_on: string;
  settles_on: string | null;
  measurement_definition: string | null;
}

export interface SecondaryReport {
  report_id: string;
  delivery_id: string;
  metric: string;
  numerator: number | null;
  denominator: number | null;
  window_days: number;
  reported_on: string;
  settles_on: string | null;
}

export interface AdLimit {
  limit_id: string;
  scope_id: string;
  ad_id: string;
  max_spend_usd: number | null;
  remaining_capacity: number | null;
  effective_on: string;
  reported_on: string;
  reason: string;
}

export interface AbTestRow {
  comparison_id: string;
  arm_id: string;
  delivery_id: string;
  assignment_method: string;
  changed_element: string;
  held_fixed: string;
  reported_on: string;
}

export interface VideoSegmentMetric {
  segment_report_id: string;
  delivery_id: string;
  segment_start_ms: number;
  segment_end_ms: number;
  segment_range_formatted: string;
  playbacks_at_start: number;
  playbacks_at_end: number;
  cta_clicks: number;
  cta_clicks_per_100_starts: number | null;
  reported_on: string;
}

export interface PlacementMetrics {
  ad_id: string;
  scope_id: string;
  region: string;
  audience: string;
  channel: string;
  os: string;
  language: string;
  scope_eligible: boolean;
  scope_max_spend_usd: number | null;
  effective_ad_limit: AdLimit | null;
  all_visible_ad_limits: AdLimit[];
  effective_cap_usd: number | null;
  delivery_ids: string[];
  deliveries: DeliveryRecord[];
  spend_usd: number;
  impressions: number;
  clicks: number;
  interactions: number;
  video_starts: number | null;
  funnel_counts: Record<string, number | null>;
  outcome_reports_used: OutcomeReport[];
  all_visible_outcome_reports: OutcomeReport[];
  qualifying_outcomes: number | null;
  primary_status: MetricStatus;
  primary_value: number | null;
  primary_unit: 'USD' | 'count';
  secondary_reports_used: SecondaryReport[];
  all_visible_secondary_reports: SecondaryReport[];
  secondary_numerator: number | null;
  secondary_denominator: number | null;
  secondary_value: number | null;
  secondary_status: MetricStatus;
  secondary_meets_limit: boolean | null;
  secondary_expected_settles_on: string | null;
  video_segments: VideoSegmentMetric[];
}

export interface AnalyzedAbArm {
  arm_id: string;
  ad_id: string;
  scope_id: string;
  delivery_ids: string[];
  assignment_method: string;
  changed_element: string;
  held_fixed: string;
  spend_usd: number;
  qualifying_outcomes: number | null;
  primary_value: number | null;
  primary_status: MetricStatus;
  secondary_numerator: number | null;
  secondary_denominator: number | null;
  secondary_value: number | null;
  secondary_status: MetricStatus;
  secondary_meets_limit: boolean | null;
  outcome_report_ids: string[];
  secondary_report_ids: string[];
  can_pool_deliveries: boolean;
  pooling_note: string;
}

export interface AnalyzedAbTest {
  comparison_id: string;
  reported_on: string;
  arms: AnalyzedAbArm[];
  summary_note: string;
}

export interface CreativeInspectionResult {
  ad_id: string;
  media_hash: string;
  media_files: string[];
  media_type: 'image' | 'carousel' | 'video' | 'none';
  inspected_with_gemini: boolean;
  visual_summary: string;
  key_details: string[];
  timestamps_or_frames: string[];
  visible_text_or_offers: string[];
  language_observed: string;
  model_used: string | null;
  error: string | null;
}

export interface AllocationItem {
  ad_variant_id: string;
  scope: { scope_id: string };
  allocation_usd: number;
}

export interface DecisionMetricItem {
  ad_variant_id: string;
  scope: { scope_id: string };
  spend_usd?: number | null;
  qualifying_outcomes?: number | null;
  primary: {
    name: string;
    value: number | null;
    unit: string;
    status: MetricStatus;
  };
  secondary: {
    name: string;
    value: number | null;
    unit: string;
    status: MetricStatus;
    operator: SecondaryOperator;
    limit: number;
    meets_limit: boolean | null;
    numerator?: number | null;
    denominator?: number | null;
  };
}

export interface CreativeRecommendationItem {
  ad_variant_id: string | null;
  element: string;
  proposed_change: string;
  reference?: string;
  reason?: string;
  source_id?: string;
}

export interface ComparisonItem {
  status: 'analyzed' | 'proposed';
  comparison_id: string | null;
  arms: string[];
  varied: string[];
  held_fixed: string[];
  finding?: string;
  decision_rule?: string;
  estimated_cost_usd?: number | null;
  available_for_test_usd?: number | null;
  fits_budget?: boolean | null;
  fits_deadline?: boolean | null;
}

export interface EvidenceRefItem {
  source_id: string;
  detail: string;
}

export interface CaseOutputRecord {
  case_id: string;
  allocations_json: AllocationItem[];
  unallocated_budget_usd: number;
  decision_metrics_json: DecisionMetricItem[];
  creative_recommendations_json: CreativeRecommendationItem[];
  comparisons_json: ComparisonItem[];
  evidence_refs_json: EvidenceRefItem[];
  rationale: string;
}

export interface TokenUsageEntry {
  case_id: string;
  purpose: 'agent_planning' | 'agent_tool_turn' | 'creative_inspection' | 'eval_qualitative';
  model: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  timestamp: string;
}

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result_summary: string;
}

export interface CaseTrace {
  case_id: string;
  campaign_id: string;
  as_of: string;
  model: string;
  tool_calls: ToolCallTrace[];
  creative_inspections: Array<{
    ad_id: string;
    media_type: string;
    inspected_with_gemini: boolean;
    cached: boolean;
  }>;
  token_usage: TokenUsageEntry[];
  validation_passed: boolean;
  validation_errors: string[];
  output: CaseOutputRecord;
  duration_ms: number;
}
