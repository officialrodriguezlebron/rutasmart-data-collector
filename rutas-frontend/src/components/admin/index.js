/**
 * Shared admin UI primitives for the inspector pages.
 *
 * Importing the barrel also pulls in the token stylesheet once, so a page
 * cannot use these components without their styles.
 */
import "./adminUi.css";

export { default as AdminPageHeader } from "./AdminPageHeader";
export { default as SectionHeader } from "./SectionHeader";
export { default as EmptyState, UnavailableState, ErrorState } from "./EmptyState";
export { default as LoadingState, SkeletonMetrics } from "./LoadingState";
export { capacityStatus, METRIC_TEXT } from "./definitions";
export { default as ScopeBar } from "./ScopeBar";
export { useServiceScope, useStopAreas } from "./useServiceScope";
export {
  HowCalculated, LoadValue, WindowTable, DailyTable, AttentionList,
} from "./Inspector";
export { default as LoadFactorChart } from "./LoadFactorChart";
export {
  Tabs, TabPanel, Segmented, DirectionSwitch, DayPicker, WindowCards, StopAreaRows, MapAutoSize,
} from "./AppView";
export { useRefresh, useSummary, useFitHeight, useDaySelection, useOccupancy } from "./useInspector";
