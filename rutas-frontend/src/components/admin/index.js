/**
 * Shared admin UI primitives for the inspector pages.
 *
 * Importing the barrel also pulls in the token stylesheet once, so a page
 * cannot use these components without their styles.
 */
import "./adminUi.css";

export { default as EmptyState, UnavailableState, ErrorState } from "./EmptyState";
export { default as LoadingState, SkeletonMetrics } from "./LoadingState";
export { capacityStatus } from "./definitions";
export { useStopAreas } from "./useStopAreas";
export { LoadValue, AttentionList } from "./Inspector";
export { default as LoadFactorChart } from "./LoadFactorChart";
export {
  Tabs, TabPanel, Segmented, DirectionSwitch, DayPicker, WindowCards, StopAreaRows, MapAutoSize,
} from "./AppView";
export { useRefresh, useSummary, useFitHeight, useDaySelection, useOccupancy } from "./useInspector";
