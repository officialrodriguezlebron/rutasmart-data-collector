/**
 * Shared admin UI primitives.
 *
 * Importing the barrel also pulls in the token stylesheet once, so a page
 * cannot use these components without their styles.
 */
import "./adminUi.css";

export { default as AdminPageHeader } from "./AdminPageHeader";
export { default as SectionHeader } from "./SectionHeader";
export { default as MetricCard } from "./MetricCard";
export { default as DataStatusBadge, DataProvenanceNotice } from "./DataStatusBadge";
export { default as EmptyState, UnavailableState, ErrorState } from "./EmptyState";
export { default as LoadingState, SkeletonMetrics } from "./LoadingState";
export { default as DemandTierLegend, PeriodLegend } from "./DemandTierLegend";
export { default as DataQualitySummary } from "./DataQualitySummary";
export { LoadFactorBar, LoadFactorByPeriod, DemandDistribution, TimeDistribution } from "./Charts";
export { useCorridorAnalytics, fetchMergedCorridor } from "./useCorridorAnalytics";
export {
  DEF, TIER_DEFS, PERIOD_DEFS, PERIOD_ORDER, TIER_ORDER, OFFICIAL_DATASET,
  capacityStatus, METRIC_TEXT,
  describeCluster, clusterActivityLabel,
} from "./definitions";
export { default as ScopeBar } from "./ScopeBar";
export { useServiceScope, useStopAreas } from "./useServiceScope";
export {
  HowCalculated, LoadValue, WindowTable, DailyTable, AttentionList,
} from "./Inspector";
export { default as LoadFactorChart } from "./LoadFactorChart";
