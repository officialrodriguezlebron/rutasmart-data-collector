"""
Pydantic response schemas for RutaSmart analytics endpoints.
Kept separate from algorithms.py so FastAPI can auto-generate OpenAPI docs.
"""

from pydantic import BaseModel
from typing import List, Dict, Optional


class FieldStopMatchOut(BaseModel):
    """Obsolete: nearest pin from app/data/field_stops.json.

    Superseded by CanonicalStopMatchOut and no longer attached to any
    response. Kept only because app/analytics/field_stop_match.py (now
    unwired) and its tests still reference it.
    """
    status:                str            # matched | needs_review | unmatched
    stop_id:               Optional[str]   = None
    stop_name:             Optional[str]   = None
    distance_m:            Optional[float] = None
    direction:             Optional[str]   = None
    confidence:            Optional[str]   = None
    ambiguous:             bool            = False
    alternative_stop_name: Optional[str]   = None
    contested:             bool            = False
    reason:                str             = ""


class CanonicalStopMatchOut(BaseModel):
    """How a detected hotspot is labelled against the verified canonical stops.

    Purely additive (app/analytics/canonical_stop_match.py): it never changes
    the cluster's id, centroid or any demand metric. Separate from the 70-stop
    evaluation ground truth and from the published passenger zones.
    """
    band:                      str            # NAMED | NEAR | UNNAMED
    display_name:              str
    canonical_stop_id:         Optional[str]   = None
    canonical_name:            Optional[str]   = None
    distance_m:                Optional[float] = None
    nearest_canonical_stop_id: Optional[str]   = None
    alternative_stop_name:     Optional[str]   = None
    contested:                 bool            = False
    reason:                    str             = ""
    # Shared physical identity across directions (the canonical stop id),
    # set only for NAMED. Opposite-direction hotspots with the same id are
    # the same place; their analytics stay separate.
    physical_location_id:      Optional[str]   = None
    # Where display_name came from: VERIFIED_STOP | NEAR_VERIFIED_STOP |
    # ROAD | BETWEEN_VERIFIED_STOPS | GENERIC. ROAD ("Along <road>"), BETWEEN
    # ("Between A and B") and GENERIC ("Stop area at <lat>, <lon>") are
    # UNNAMED fallbacks, never a verified stop.
    label_source:              str             = ""
    road_name:                 Optional[str]   = None
    # BETWEEN_VERIFIED_STOPS ("Between A and B"): the verified stops either
    # side of it along the route, in the direction of travel.
    between_from:              Optional[str]   = None
    between_to:                Optional[str]   = None


class CanonicalStopOut(BaseModel):
    """One verified canonical stop that can name a hotspot (read-only)."""
    canonical_stop_id: str
    canonical_name:    str
    direction:         str            # BOTH | MALANDAY-RECTO | RECTO-MALANDAY
    latitude:          float
    longitude:         float
    # DISPLAY position on the requested direction's route (route_display.py),
    # set only when a direction is given and the stop is within 100 m of it.
    # latitude/longitude above stay the verified coordinate.
    display_latitude:  Optional[float] = None
    display_longitude: Optional[float] = None
    route_offset_m:    Optional[float] = None


class StopClusterOut(BaseModel):
    cluster_id:      int
    centroid_lat:    float
    centroid_lon:    float
    point_count:     int
    avg_occupancy:   float
    max_occupancy:   int
    demand_tier:     str
    peak_period:     str
    load_factor_pct: float
    noise_ratio_pct: float
    avg_velocity_ms: float = 0.0
    cluster_type:    str   = "TRUE_STOP"
    # TRUE_STOP | CREEPING_QUEUE | MOVING

    # Optional hotspot label from the verified canonical stops. Defaults to
    # None; when set it never changes any field above.
    canonical_stop_match: Optional[CanonicalStopMatchOut] = None

    # DISPLAY position only (app/analytics/route_display.py): the centroid
    # projected onto the selection's direction route, for drawing the marker
    # on the road. centroid_lat/centroid_lon above remain the analytical
    # DBSCAN centroid. None when the direction is mixed or the centroid is
    # more than 50 m from the route (then the centroid itself is drawn);
    # route_offset_m is the centroid's distance from the route.
    display_latitude:  Optional[float] = None
    display_longitude: Optional[float] = None
    route_offset_m:    Optional[float] = None

    # SUPPORT, descriptive only (algorithms.cluster_support). point_count is
    # GPS readings, which grows with dwell time; these count independent
    # evidence. vehicle_count is set by the merged endpoint (distinct jeep
    # codes of the member trips). None where not computed.
    trip_count:      Optional[int] = None
    visit_count:     Optional[int] = None
    vehicle_count:   Optional[int] = None
    trips_by_period: Optional[Dict[str, int]] = None


class DBSCANResult(BaseModel):
    trip_id:      str
    clusters:     List[StopClusterOut]
    noise_ratio:  float          # fraction of POOR logs excluded (0–1)
    eps_m:        float
    min_samples:  int
    total_input:  int            # logs before POOR filter
    dbscan_input: int            # logs clustered (after POOR + velocity gate)
    noise_points: int            # DBSCAN spatial noise (not POOR logs)
    moving_excluded: int = 0     # MOVING points gated out before clustering


class PeriodStat(BaseModel):
    avg_lf:    float
    max_lf:    float
    log_count: int


class LoadFactorResult(BaseModel):
    trip_id:           str
    official_capacity: int
    overall:           Dict[str, float]   # avg_lf, max_lf, min_lf, log_count
    by_period:         Dict[str, PeriodStat]


class TierCount(BaseModel):
    count: int
    pct:   float


class DemandResult(BaseModel):
    trip_id:      str
    distribution: Dict[str, TierCount]   # Normal | Moderate | High | Critical


class PeriodCount(BaseModel):
    count: int
    pct:   float


class TimeResult(BaseModel):
    trip_id:      str
    distribution: Dict[str, PeriodCount]


class GPSQualityResult(BaseModel):
    trip_id:          str
    total_logs:       int
    good_count:       int
    acceptable_count: int
    poor_count:       int
    good_pct:         float
    acceptable_pct:   float
    poor_pct:         float
    dbscan_eligible:  int
    dbscan_excluded:  int


class FullAnalyticsResult(BaseModel):
    """
    Single-call endpoint — runs all four features and returns combined output.
    This is what the Admin/Analyst dashboard calls.
    """
    trip_id:     str
    gps_quality: GPSQualityResult
    dbscan:      DBSCANResult
    load_factor: LoadFactorResult
    demand:      DemandResult
    time_dist:   TimeResult


# ── Sensitivity analysis schemas ──────────────────────────────────────────────

class SensitivityRow(BaseModel):
    eps_m:                float
    min_samples:          int
    cluster_count:        int
    noise_points:         int
    dbscan_input:         int
    avg_cluster_size:     float
    centroid_spread_m:    float
    true_stop_count:      int
    creeping_queue_count: int
    moving_count:         int
    noise_ratio:          float


class SensitivityResult(BaseModel):
    trip_id:    str
    rows:       List[SensitivityRow]
    recommended: dict   # highlights the (eps=50, minPts=5) cell


# ── Inter-route overlap schemas ───────────────────────────────────────────────

class OverlapSegment(BaseModel):
    cluster_id:    int
    centroid:      dict   # {lat, lon}
    total_points:  int
    trip_a_points: int
    trip_b_points: int


class OverlapResult(BaseModel):
    trip_a_id:        str
    trip_b_id:        str
    overlap_segments: List[OverlapSegment]
    trip_a_only:      List[OverlapSegment]
    trip_b_only:      List[OverlapSegment]
    eps_m:            float
    min_samples:      int
    total_a:          int
    total_b:          int


# ── Cluster evaluation schemas (ML metrics) ───────────────────────────────────

class SilhouetteResultOut(BaseModel):
    score:          float
    per_cluster:    List[dict]
    interpretation: str
    n_clusters:     int
    n_points:       int


class DaviesBouldinResultOut(BaseModel):
    index:          float
    per_cluster:    List[dict]
    interpretation: str
    n_clusters:     int


class GroundTruthMatchOut(BaseModel):
    cluster_id:    int
    detected_lat:  float
    detected_lon:  float
    nearest_stop:  str
    gt_lat:        float
    gt_lon:        float
    offset_m:      float
    matched:       bool


class ClusterEvaluationOut(BaseModel):
    """
    Full ML evaluation result — Silhouette + Davies-Bouldin + Ground Truth.
    Required by professor's revision to Chapter 3.
    """
    # Internal validity metrics
    silhouette:     SilhouetteResultOut
    davies_bouldin: DaviesBouldinResultOut

    # External validity (ground truth comparison)
    match_threshold_m: float
    matches:           List[GroundTruthMatchOut]
    mae_m:             float
    true_positives:    int
    false_positives:   int
    false_negatives:   int
    precision:         float
    recall:            float
    f1_score:          float

    # Context
    eps_m:        float
    min_samples:  int
    total_input:  int
    dbscan_input: int
    noise_ratio:  float
