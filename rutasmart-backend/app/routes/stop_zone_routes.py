from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session
from sqlalchemy import func
from datetime import datetime, timedelta
from typing import Optional

from app.database import get_db
from app.models.trip import Trip, TripStatusEnum
from app.models.gps_log import GPSLog, GPSQualityEnum
from app.models.published_stop_zone import PublishedStopZone
from app.analytics.algorithms import GPSPoint, run_dbscan
from app.analytics.corridor import haversine_m
from app.analytics import route_geometry, stop_publication as pub
from app.analytics.cluster_evaluation import GROUND_TRUTH_STOPS
from app.analytics.canonical_stop_match import (
    BAND_NAMED, BAND_NEAR, CANDIDATES as _CANDIDATES, name_hotspots as _name_hotspots,
)
from app.security import require_role
from app.analytics_cache import cached_analytics, run_heavy, trips_version, zones_version
from app.rate_limit import (ADMIN_HEAVY_LIMIT, HEAVY_ANALYTICS_LIMIT, api_identity,
                            api_limits_disabled, limiter)

router = APIRouter()

_NEAR_M   = 50.0
_APPROX_M = 120.0


def _canonical_zone_labels(points, direction):
    """Names for stop zones from the ONE hotspot matcher (canonical_stop_match).

    Same verified registry, bands, tie/contest rules and fallbacks (route road,
    stable centroid label) as Demand Hotspots and the trip maps, so a zone and
    the hotspot at the same place carry the same name. All zones of one
    direction are named together so contests resolve exactly as for hotspots.
    Returns one CanonicalStopMatch dict per (lat, lon), in order.
    """
    return [m.to_dict() for m in _name_hotspots(list(points), direction, _CANDIDATES)]


def _nearest_gt_banded(lat: float, lon: float) -> tuple:
    """(display_name, raw_gt_name) against the 70-stop EVALUATION ground truth.

    Kept only for `nearest_gt_name`, which the evaluation views read. It is not
    a zone's display name: that comes from _canonical_zone_labels()."""
    best_d, best_n = float("inf"), None
    for name, gt_lat, gt_lon in GROUND_TRUTH_STOPS:
        d = haversine_m(lat, lon, gt_lat, gt_lon)
        if d < best_d:
            best_d, best_n = d, name
    if best_d <= _NEAR_M:
        return (f"near {best_n}", best_n)
    if best_d <= _APPROX_M:
        return (f"near {best_n} (approx.)", best_n)
    return (f"New area near {best_n}", best_n)

TIER_COLOR = {
    "Normal":   "#2e7d32",
    "Moderate": "#f9a825",
    "High":     "#ef6c00",
    "Critical": "#c62828",
}

VALID_DIRECTIONS = {"MALANDAY-RECTO", "RECTO-MALANDAY"}


def _get_completed_trips(route_id: str, db: Session, direction: Optional[str] = None):
    """
    Fetch completed trips for a route.
    If direction is given, filter to only that direction.
    Handles MR-001 variants (MR001, MR_001).
    """
    normalized = route_id.strip().upper().replace(" ", "")
    if normalized in ("MR-001", "MR001", "MR_001"):
        q = (
            db.query(Trip)
            .filter(
                Trip.status == TripStatusEnum.COMPLETED,
                func.replace(
                    func.replace(func.upper(Trip.route_id), "_", ""), "-", ""
                ).in_(["MR001"])
            )
        )
    else:
        q = db.query(Trip).filter(
            Trip.route_id == route_id,
            Trip.status == TripStatusEnum.COMPLETED,
        )

    if direction and direction in VALID_DIRECTIONS:
        q = q.filter(Trip.direction == direction)

    return q.all()


_ZONE_QUALITY = (GPSQualityEnum.GOOD, GPSQualityEnum.ACCEPTABLE)


def _zone_points(trips, db: Session):
    """(points, capacity) for publish and preview, in one query.

    Replaces one log query per trip. The pooled points are identical and in
    the same sequence: trips in the order given, and within each trip the
    logs in insertion order (log id). DBSCAN is sensitive to input order, so
    this is deliberate. The per-trip query had no ORDER BY, so its order was
    whatever the database returned, which for an append-only table is
    insertion order; this makes that explicit.

    The capacity is the last trip's, exactly as the per-trip loop left it.
    """
    ids = [t.trip_id for t in trips]
    by_trip = {tid: [] for tid in ids}
    if ids:
        for log in (db.query(GPSLog)
                    .filter(GPSLog.trip_id.in_(ids),
                            GPSLog.gps_quality_flag.in_(list(_ZONE_QUALITY)))
                    .order_by(GPSLog.id.asc())
                    .all()):
            bucket = by_trip.get(log.trip_id)
            if bucket is not None:
                bucket.append(log)

    all_points = []
    cap = 26
    for trip in trips:
        cap = trip.official_capacity or 26
        for log in by_trip[trip.trip_id]:
            all_points.append(GPSPoint(
                log_id=str(log.log_id),
                trip_id=trip.trip_id,
                latitude=log.latitude,
                longitude=log.longitude,
                accuracy=log.accuracy,
                occupancy_count=log.occupancy_count,
                timestamp=log.timestamp,
                gps_quality_flag=str(
                    log.gps_quality_flag.value
                    if hasattr(log.gps_quality_flag, "value")
                    else log.gps_quality_flag
                ),
            ))
    return all_points, cap


# ── Trip-day coverage, shared by recommendations and action items ─────────
_COVER_M = 50.0
_COVER_LAT_TOL = 0.00045
_COVER_LON_TOL = 0.00060


def _cover_points(trip_ids, db: Session) -> dict:
    """GOOD/ACCEPTABLE (lat, lon) per trip, fetched once for every zone."""
    points_by_trip: dict = {tid: [] for tid in trip_ids}
    if trip_ids:
        for row_tid, row_lat, row_lon in (
            db.query(GPSLog.trip_id, GPSLog.latitude, GPSLog.longitude)
            .filter(
                GPSLog.trip_id.in_(list(trip_ids)),
                GPSLog.gps_quality_flag.in_(list(_ZONE_QUALITY)),
            )
            .all()
        ):
            points_by_trip[row_tid].append((float(row_lat), float(row_lon)))
    return points_by_trip


def _days_covered(z_lat: float, z_lon: float, trip_day_map: dict, points_by_trip: dict) -> int:
    """Collection days with at least one point within _COVER_M of the zone.

    Bounding-box pre-filter, then exact Haversine: the same two tests, in the
    same order, that the per-(zone, day, trip) SQL used to apply.
    """
    lat_lo, lat_hi = z_lat - _COVER_LAT_TOL, z_lat + _COVER_LAT_TOL
    lon_lo, lon_hi = z_lon - _COVER_LON_TOL, z_lon + _COVER_LON_TOL
    days_covered = 0
    for _day, trip_ids in trip_day_map.items():
        hit = False
        for tid in trip_ids:
            if hit:
                break
            for cand_lat, cand_lon in points_by_trip.get(tid, ()):
                if not (lat_lo <= cand_lat <= lat_hi and lon_lo <= cand_lon <= lon_hi):
                    continue
                if haversine_m(z_lat, z_lon, cand_lat, cand_lon) <= _COVER_M:
                    hit = True
                    break
        if hit:
            days_covered += 1
    return days_covered


def _completed_trips_version(db: Session, route_id: str, direction=None) -> tuple:
    trips = _get_completed_trips(route_id, db, direction=direction)
    return trips_version(db, [t.trip_id for t in trips])


def _preview_version(db, route_id: str, direction: str, **_):
    if direction not in VALID_DIRECTIONS:
        return None                       # the endpoint rejects it
    # The preview compares with what is live, so a publish or restore
    # invalidates it as well as a new trip does.
    return (_completed_trips_version(db, route_id, direction),
            zones_version(db, route_id, direction))


def _recommendations_version(db, route_id: str, direction: str, **_):
    if direction not in VALID_DIRECTIONS:
        return None
    return (_completed_trips_version(db, route_id, direction),
            zones_version(db, route_id, direction))


# ── Shared: the publication candidates for one direction ──────────────────

def _live_rows(db: Session, route_id: str, direction: str):
    return (db.query(PublishedStopZone)
            .filter(PublishedStopZone.route_id == route_id,
                    PublishedStopZone.direction == direction)
            .order_by(PublishedStopZone.rank)
            .all())


def _live_brief(db: Session, route_id: str, direction: str) -> list:
    rows = _live_rows(db, route_id, direction)
    labels = _canonical_zone_labels([(float(z.lat), float(z.lon)) for z in rows], direction)
    return [{"rank": z.rank, "lat": z.lat, "lon": z.lon, "point_count": z.point_count,
             "name": m["display_name"]} for z, m in zip(rows, labels)]


def _candidates(route_id: str, direction: str, db: Session) -> dict:
    """Everything preview shows and publish writes, computed once, the same way.

    Eligible trips, detection settings and candidate checks are documented in
    app/analytics/stop_publication.py. All eligible trips are used."""
    trips = _get_completed_trips(route_id, db, direction=direction)
    all_points, cap = _zone_points(trips, db) if trips else ([], 26)
    trips_used = len({p.trip_id for p in all_points})
    out = {"trips": trips, "points": all_points, "zones": [], "excluded": [],
           "eligibility": pub.eligibility(len(trips), trips_used), "fingerprint": None}
    if not all_points:
        return out
    result = run_dbscan(all_points, cap, eps_m=pub.EPS_M, min_samples=pub.MIN_SAMPLES)
    cands, excluded = pub.split_candidates(result.get("clusters", []))
    checks = pub.assess(cands, direction, trips_used)
    labels = _canonical_zone_labels([(ch["snapped_lat"], ch["snapped_lon"]) for ch in checks], direction)
    zones = []
    for rank, (c, ch, m) in enumerate(zip(cands, checks, labels), start=1):
        tier = getattr(c, "demand_tier", "Normal")
        zones.append({
            "rank": rank,
            "cluster_id": int(c.cluster_id),
            "name": m["display_name"],
            "canonical_stop_match": m,
            "lat": ch["snapped_lat"],
            "lon": ch["snapped_lon"],
            "point_count": int(c.point_count),
            "demand_tier": tier,
            "avg_occupancy": round(getattr(c, "avg_occupancy", 0), 1),
            "peak_period": getattr(c, "peak_period", "—"),
            "load_factor_pct": round(getattr(c, "load_factor_pct", 0), 1),
            "color": TIER_COLOR.get(tier, "#1565c0"),
            "cluster_type": getattr(c, "cluster_type", "TRUE_STOP"),
            **{k: ch[k] for k in ("offset_from_route_m", "trip_count", "trip_share", "visit_count",
                                  "readings_per_visit", "blocking", "warnings")},
        })
    out["zones"] = zones
    out["excluded"] = [{"cluster_type": c.cluster_type, "point_count": int(c.point_count),
                        "lat": round(c.centroid_lat, 7), "lon": round(c.centroid_lon, 7),
                        "trip_count": len(c.trip_ids or [])} for c in excluded]
    out["fingerprint"] = pub.fingerprint(direction, [t.trip_id for t in trips], len(all_points), zones)
    return out


# ── Admin: publish stop zones for a route + direction ──────────────────────

@router.post("/admin/route/{route_id}/publish-stops", tags=["Admin"],
             dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(HEAVY_ANALYTICS_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
def publish_stop_zones(
    request: Request,
    route_id: str,
    direction: str = Query("MALANDAY-RECTO",
                           description="MALANDAY-RECTO or RECTO-MALANDAY"),
    expected_fingerprint: Optional[str] = Query(
        None, description="fingerprint of the preview being approved (required)"),
    db: Session = Depends(get_db),
):
    """
    Publish the reviewed preview for ONE direction. ADMIN only.

    Recomputes the candidates exactly as the preview does (all eligible
    trips; settings in app/analytics/stop_publication.py) and publishes only
    when:
      * expected_fingerprint is given (428 otherwise: preview first), and it
        equals the recomputed fingerprint (409: the data changed since the
        preview, so what would go live is not what was reviewed);
      * no candidate has a blocking check (409 with the reasons).
    Then it atomically replaces this route+direction's zones; the other
    direction is untouched. The response carries the replaced publication as
    a snapshot that POST .../stop-zones/restore accepts, for rollback.

    A code deployment never publishes: this explicit request is the only way.
    """
    return run_heavy(lambda: _publish_stop_zones(route_id, direction, expected_fingerprint, db), db)


def _publish_stop_zones(route_id: str, direction: str, expected_fingerprint: Optional[str], db: Session):
    if direction not in VALID_DIRECTIONS:
        raise HTTPException(
            status_code=422,
            detail=f"direction must be one of: {', '.join(VALID_DIRECTIONS)}"
        )
    dir_label = "Malanday → Recto" if direction == "MALANDAY-RECTO" else "Recto → Malanday"

    cand = _candidates(route_id, direction, db)
    trips, all_points, zones = cand["trips"], cand["points"], cand["zones"]
    if not trips:
        raise HTTPException(
            status_code=404,
            detail=f"No completed {dir_label} trips found for route {route_id}. "
                   "Record and complete at least one trip in this direction before publishing."
        )
    if not all_points:
        raise HTTPException(
            status_code=422,
            detail="Trips found but no GOOD or ACCEPTABLE GPS logs after quality filtering."
        )
    if not zones:
        raise HTTPException(
            status_code=422,
            detail="No stop clusters (TRUE_STOP) were found in the pooled GPS data. "
                   "Nothing was published."
        )
    if not expected_fingerprint:
        raise HTTPException(
            status_code=428,
            detail="Run the preview for this direction and publish from it "
                   "(expected_fingerprint is required)."
        )
    if expected_fingerprint != cand["fingerprint"]:
        raise HTTPException(
            status_code=409,
            detail="The data changed since the preview (new or changed trips, or a "
                   "different route geometry). Review the new preview before publishing."
        )
    blocked = [f"#{z['rank']} {z['name']}: " + "; ".join(z["blocking"]) for z in zones if z["blocking"]]
    if blocked:
        raise HTTPException(
            status_code=409,
            detail="Not published: some candidates fail the checks. " + " | ".join(blocked[:10])
        )

    live = _live_rows(db, route_id, direction)
    replaced = pub.snapshot_from_rows(route_id, direction, live) if live else None

    now = datetime.utcnow()
    # Atomic replace — delete only this direction's zones, keep the other
    db.query(PublishedStopZone).filter(
        PublishedStopZone.route_id == route_id,
        PublishedStopZone.direction == direction,
    ).delete()
    for z in zones:
        db.add(PublishedStopZone(
            route_id        = route_id,
            direction       = direction,
            cluster_id      = z["cluster_id"],
            lat             = z["lat"],
            lon             = z["lon"],
            point_count     = z["point_count"],
            demand_tier     = z["demand_tier"],
            avg_occupancy   = z["avg_occupancy"],
            peak_period     = z["peak_period"],
            load_factor_pct = z["load_factor_pct"],
            color           = z["color"],
            rank            = z["rank"],
            published_at    = now,
            trips_analyzed  = len(trips),
            logs_analyzed   = len(all_points),
        ))
    db.commit()

    return {
        "published":      True,
        "route_id":       route_id,
        "direction":      direction,
        "stop_zones":     len(zones),
        "trips_analyzed": len(trips),
        "logs_analyzed":  len(all_points),
        "published_at":   now.isoformat() + "Z",
        "fingerprint":    cand["fingerprint"],
        "eligibility":    cand["eligibility"],
        "replaced_snapshot": replaced,
        "message": (
            f"Published {len(zones)} stop zones for {dir_label} "
            f"from {len(trips)} trips ({len(all_points)} GPS logs)."
        ),
    }


# ── Admin: dry-run preview — same computation as publish, nothing saved ────

@router.get("/admin/route/{route_id}/preview-stops", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(ADMIN_HEAVY_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
@cached_analytics("preview-stops", _preview_version)
def preview_stop_zones(
    request: Request,
    route_id: str,
    direction: str = Query("MALANDAY-RECTO"),
    db: Session = Depends(get_db),
):
    """
    Dry run of publish-stops: the exact candidates publish would write, each
    with its support (distinct trips, visits), distance from the approved
    route line, verified-stop match and checks; the spatial comparison with
    the live publication; the eligibility rule and settings; and the
    fingerprint publish must be given. Nothing is written.
    """
    if direction not in VALID_DIRECTIONS:
        raise HTTPException(
            status_code=422,
            detail=f"direction must be one of: {', '.join(VALID_DIRECTIONS)}"
        )
    cand = _candidates(route_id, direction, db)
    live = _live_brief(db, route_id, direction)
    base = {
        "route_id":         route_id,
        "direction":        direction,
        "eligibility":      cand["eligibility"],
        "settings":         pub.SETTINGS,
        "geometry_version": route_geometry.VERSION,
        "live_zone_count":  len(live),
    }
    if not cand["trips"]:
        return {**base, "clusters": [], "publishable": False,
                "message": "No completed trips found for this direction."}
    if not cand["points"]:
        return {**base, "clusters": [], "publishable": False,
                "message": "No GOOD/ACCEPTABLE GPS logs found for this direction."}

    zones = cand["zones"]
    blocking = sum(1 for z in zones if z["blocking"])
    return {
        **base,
        "trips_analyzed": len(cand["trips"]),
        "logs_analyzed":  len(cand["points"]),
        "fingerprint":    cand["fingerprint"],
        "publishable":    bool(zones) and blocking == 0,
        "blocking_count": blocking,
        "excluded":       cand["excluded"],
        "comparison":     pub.compare(live, zones),
        "clusters": [{**z, "centroid_lat": z["lat"], "centroid_lon": z["lon"]} for z in zones],
    }


# ── Admin: recoverable snapshot and restore of the live publication ────────

@router.get("/admin/route/{route_id}/stop-zones/snapshot", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
def snapshot_stop_zones(
    route_id: str,
    direction: str = Query(...),
    db: Session = Depends(get_db),
):
    """Every stored field of this direction's live zones, with a checksum.
    Save it before publishing; POST .../stop-zones/restore puts it back."""
    if direction not in VALID_DIRECTIONS:
        raise HTTPException(status_code=422, detail="unknown direction")
    rows = _live_rows(db, route_id, direction)
    if not rows:
        raise HTTPException(status_code=404, detail=f"No stop zones are published for {direction}.")
    return pub.snapshot_from_rows(route_id, direction, rows)


@router.post("/admin/route/{route_id}/stop-zones/restore", tags=["Admin"],
             dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(HEAVY_ANALYTICS_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
def restore_stop_zones(
    request: Request,
    route_id: str,
    direction: str = Query(...),
    body: dict = Body(...),
    db: Session = Depends(get_db),
):
    """Roll one direction back to a saved snapshot. ADMIN only.

    The body is {"confirm_direction": <direction>, "snapshot": <snapshot>}.
    Only an unaltered snapshot of this route and direction whose zones lie on
    the approved route line is accepted (stop_publication.validate_snapshot);
    the zones are restored exactly, including their original publish time.
    The other direction is untouched."""
    if direction not in VALID_DIRECTIONS:
        raise HTTPException(status_code=422, detail="unknown direction")
    if body.get("confirm_direction") != direction:
        raise HTTPException(status_code=409, detail="confirm_direction must repeat the direction")
    try:
        zones = pub.validate_snapshot(body.get("snapshot"), route_id, direction)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=f"Snapshot rejected: {e}")

    live = _live_rows(db, route_id, direction)
    replaced = pub.snapshot_from_rows(route_id, direction, live) if live else None
    db.query(PublishedStopZone).filter(
        PublishedStopZone.route_id == route_id,
        PublishedStopZone.direction == direction,
    ).delete()
    for z in zones:
        db.add(PublishedStopZone(route_id=route_id, direction=direction,
                                 **{k: (pub.parse_ts(v) if k == "published_at" else v)
                                    for k, v in z.items()}))
    db.commit()
    return {"restored": True, "route_id": route_id, "direction": direction,
            "stop_zones": len(zones), "published_at": zones[0]["published_at"],
            "replaced_snapshot": replaced}


# ── Admin: view published stop zones (per direction) ───────────────────────

@router.get("/admin/route/{route_id}/published-stops", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
def get_published_stops_admin(
    route_id: str,
    direction: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """
    Admin view of currently published stop zones.
    If direction is given, returns only that direction.
    Otherwise returns a summary of both directions.
    """
    if direction:
        zones = (
            db.query(PublishedStopZone)
            .filter(
                PublishedStopZone.route_id == route_id,
                PublishedStopZone.direction == direction,
            )
            .order_by(PublishedStopZone.rank)
            .all()
        )
        if not zones:
            return {
                "route_id":   route_id,
                "direction":  direction,
                "published":  False,
                "stop_zones": [],
                "message":    f"No stop zones published for direction {direction}.",
            }
        labels = _canonical_zone_labels([(float(z.lat), float(z.lon)) for z in zones], direction)
        return {
            "route_id":       route_id,
            "direction":      direction,
            "published":      True,
            "published_at":   zones[0].published_at.isoformat() + "Z",
            "trips_analyzed": zones[0].trips_analyzed,
            "logs_analyzed":  zones[0].logs_analyzed,
            "stop_zones": [
                {
                    "cluster_id":      z.cluster_id,
                    "name":            m["display_name"],
                    "canonical_stop_match": m,
                    "lat":             z.lat,
                    "lon":             z.lon,
                    "point_count":     z.point_count,
                    "demand_tier":     z.demand_tier,
                    "avg_occupancy":   z.avg_occupancy,
                    "peak_period":     z.peak_period,
                    "load_factor_pct": z.load_factor_pct,
                    "color":           z.color,
                    "rank":            z.rank,
                }
                for z, m in zip(zones, labels)
            ],
        }

    # No direction — return summary of both
    summary = {}
    for dir_key in VALID_DIRECTIONS:
        zones = (
            db.query(PublishedStopZone)
            .filter(
                PublishedStopZone.route_id == route_id,
                PublishedStopZone.direction == dir_key,
            )
            .order_by(PublishedStopZone.rank)
            .all()
        )
        if zones:
            summary[dir_key] = {
                "published":      True,
                "stop_zones":     len(zones),
                "trips_analyzed": zones[0].trips_analyzed,
                "logs_analyzed":  zones[0].logs_analyzed,
                "published_at":   zones[0].published_at.isoformat() + "Z",
            }
        else:
            summary[dir_key] = {"published": False}

    return {
        "route_id": route_id,
        "directions": summary,
    }


# ── Public: read published stop zones ─────────────────────────────────────

@router.get("/public/route/{route_id}/stop-zones", tags=["Public"])
def get_public_stop_zones(
    route_id: str,
    direction: str = Query("MALANDAY-RECTO"),
    db: Session = Depends(get_db),
):
    """
    Public read-only endpoint.
    Returns published stop zones for the given direction.
    Defaults to MALANDAY-RECTO for backwards compatibility.
    """
    zones = (
        db.query(PublishedStopZone)
        .filter(
            PublishedStopZone.route_id == route_id,
            PublishedStopZone.direction == direction,
        )
        .order_by(PublishedStopZone.rank)
        .all()
    )

    if not zones:
        return {
            "route_id":   route_id,
            "direction":  direction,
            "published":  False,
            "stop_zones": [],
            "total_trips_analyzed": 0,
            "message":    f"Stop zones not yet published for {direction}.",
        }

    labels = _canonical_zone_labels([(float(z.lat), float(z.lon)) for z in zones], direction)
    return {
        "route_id":             route_id,
        "direction":            direction,
        "published":            True,
        "published_at":         zones[0].published_at.isoformat() + "Z",
        "total_trips_analyzed": zones[0].trips_analyzed,
        "total_logs_clustered": zones[0].logs_analyzed,
        "stop_zones": [
            {
                "cluster_id":      z.cluster_id,
                "name":            m["display_name"],
                "canonical_stop_match": m,
                "lat":             z.lat,
                "lon":             z.lon,
                "point_count":     z.point_count,
                "demand_tier":     z.demand_tier,
                "avg_occupancy":   z.avg_occupancy,
                "peak_period":     z.peak_period,
                "load_factor_pct": z.load_factor_pct,
                "color":           z.color,
                "rank":            z.rank,
            }
            for z, m in zip(zones, labels)
        ],
        # The settings publish actually uses (this used to say 15 m / 10).
        "parameters": {"eps_m": pub.EPS_M, "min_samples": pub.MIN_SAMPLES},
        "basis": ("Observed vehicle stops: where recorded jeepneys' GPS shows them "
                  "stationary. Not counted boardings, alightings or demand."),
        "geometry_version": route_geometry.VERSION,
    }


# ── Admin: rule-based recommendations per published stop zone ─────────────

@router.get("/stop-zones/recommendations", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(ADMIN_HEAVY_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
@cached_analytics("recommendations", _recommendations_version)
def get_stop_zone_recommendations(
    request: Request,
    route_id:  str = Query("MR-001"),
    direction: str = Query("MALANDAY-RECTO"),
    db: Session = Depends(get_db),
):
    """
    For each published stop zone in the given direction, returns:
      - demand_tier  (High/Medium/Low — mapped from Critical/High/Moderate/Normal)
      - confidence   (High/Medium/Low — trip-day coverage relative to total days)
      - recommendation (rule-based text, no ML)
      - nearest_gt_name (nearest ground-truth stop within 50 m)
    Pure function — no writes.
    """
    PHT_OFFSET = timedelta(hours=8)

    if direction not in VALID_DIRECTIONS:
        raise HTTPException(
            status_code=422,
            detail=f"direction must be one of: {', '.join(VALID_DIRECTIONS)}"
        )

    zones = (
        db.query(PublishedStopZone)
        .filter(
            PublishedStopZone.route_id  == route_id,
            PublishedStopZone.direction == direction,
        )
        .order_by(PublishedStopZone.rank)
        .all()
    )

    if not zones:
        return {
            "route_id":        route_id,
            "direction":       direction,
            "total_trip_days": 0,
            "zones":           [],
            "message":         "No published stop zones found for this direction.",
        }

    trips = _get_completed_trips(route_id, db, direction=direction)

    # PHT date → [trip_id, ...]
    trip_day_map: dict = {}
    for trip in trips:
        if trip.start_time:
            pht_day = (trip.start_time + PHT_OFFSET).strftime("%Y-%m-%d")
            trip_day_map.setdefault(pht_day, []).append(trip.trip_id)
    total_trip_days = len(trip_day_map)

    def _map_tier(raw: str) -> str:
        if raw in ("Critical", "High"):
            return "High"
        if raw == "Moderate":
            return "Medium"
        return "Low"

    def _recommend(tier: str, conf: str, days: int) -> str:
        if days < 3:
            return "Insufficient data — continue monitoring"
        if tier == "High" and conf == "High":
            return "Consider formalizing this location"
        if tier == "High" and conf == "Medium":
            return "Showing consistent demand — prioritize for formalization review"
        if tier == "High" and conf == "Low":
            return "Monitor before formalizing — demand inconsistent across collection days"
        if tier == "Low" and conf == "High":
            return "Stop underutilized — consider consolidating with nearby stop"
        return "Continue monitoring — moderate demand, not yet a formalization candidate"

    # ── Candidate points, fetched once ───────────────────────────────────
    # This loop used to issue the bounding-box query per (zone, day, trip),
    # which on the official dataset meant ~146 round trips for one request.
    # Every one of those queries read the same table with the same quality
    # filter; only the bounding box differed, and the box is cheap to apply
    # in Python. So the rows are fetched once for the trips in scope and the
    # box plus Haversine are evaluated in memory.
    #
    # The per-query LIMIT 50 is deliberately not reproduced. It was a guard
    # on how many candidates one bounding box could return, and because the
    # loop only asks "is ANY point within COVER_M", the limit could only
    # ever hide a qualifying point, never add one. Dropping it can therefore
    # only make coverage more accurate, and the equivalence check against
    # the pre-change responses confirms it changes nothing on this dataset.
    scoped_trip_ids = sorted({tid for tids in trip_day_map.values() for tid in tids})
    points_by_trip = _cover_points(scoped_trip_ids, db)

    labels = _canonical_zone_labels([(float(z.lat), float(z.lon)) for z in zones], direction)
    result_zones = []
    for zone, label in zip(zones, labels):
        z_lat = float(zone.lat)
        z_lon = float(zone.lon)

        # Trip-day coverage — bounding box pre-filter + exact Haversine.
        days_covered = _days_covered(z_lat, z_lon, trip_day_map, points_by_trip)

        coverage_pct = (days_covered / total_trip_days * 100) if total_trip_days else 0.0
        confidence   = "High" if coverage_pct >= 60 else "Medium" if coverage_pct >= 30 else "Low"
        demand_tier  = _map_tier(zone.demand_tier or "Normal")
        nearest_gt = _nearest_gt_banded(z_lat, z_lon)[1]

        result_zones.append({
            "cluster_id":            zone.cluster_id,
            "source":                "published",
            "name":                  label["display_name"],
            "canonical_stop_match":  label,
            "nearest_gt_name":       nearest_gt,
            "centroid_lat":          round(z_lat, 7),
            "centroid_lon":          round(z_lon, 7),
            "demand_tier_raw":       zone.demand_tier,
            "demand_tier":           demand_tier,
            "trip_day_coverage":     days_covered,
            "total_trip_days":       total_trip_days,
            "trip_day_coverage_pct": round(coverage_pct, 1),
            "confidence":            confidence,
            "recommendation":        _recommend(demand_tier, confidence, days_covered),
            "avg_occupancy":         float(zone.avg_occupancy or 0),
            "peak_period":           zone.peak_period or "—",
            "point_count":           int(zone.point_count),
            "load_factor_pct":       float(zone.load_factor_pct or 0),
            "rank":                  zone.rank,
        })

    return {
        "route_id":        route_id,
        "direction":       direction,
        "total_trip_days": total_trip_days,
        "zones":           result_zones,
    }


# ── Admin: action items — top 3 prioritized recommendations ───────────────

@router.get("/admin/action-items", tags=["Admin"],
            dependencies=[Depends(require_role("ADMIN"))])
@limiter.limit(ADMIN_HEAVY_LIMIT, key_func=api_identity, exempt_when=api_limits_disabled)
def get_action_items(request: Request, db: Session = Depends(get_db)):
    """
    Returns up to 3 prioritized action items derived from published stop zones
    and trip load factor data.

    P1 — Formalize candidate: High-demand zone with High trip-day coverage (>=60%)
    P2 — Staffing signal: period+direction with avg load factor >= 85%
         (approximated from trip start times — not per-stop measurements)
    P3 — Consolidation candidate: Low-demand zone with High trip-day coverage (>=60%)
    """
    PHT_OFFSET = timedelta(hours=8)

    def _verified_stop_name(lat: float, lon: float, direction: Optional[str] = None) -> Optional[str]:
        """The verified canonical stop this zone is named after (NAMED or
        NEAR, same matcher as every map), or None. Never the evaluation
        ground truth, which is a separate dataset."""
        m = _canonical_zone_labels([(lat, lon)], direction)[0]
        return m["canonical_name"] if m["band"] in (BAND_NAMED, BAND_NEAR) else None

    def _period_local(h: int) -> str:
        if   6 <= h <  9: return "Morning Peak"
        elif 9 <= h < 16: return "Midday"
        elif 16 <= h < 19: return "Afternoon Peak"
        else:              return "Off-Peak"

    all_trips = _get_completed_trips("MR-001", db)

    trip_day_map: dict = {}
    for trip in all_trips:
        if trip.start_time:
            pht_day = (trip.start_time + PHT_OFFSET).strftime("%Y-%m-%d")
            trip_day_map.setdefault(pht_day, []).append(trip.trip_id)
    total_trip_days = len(trip_day_map)

    # Every candidate point is fetched once, on first use, instead of one
    # bounding-box query per (zone, day, trip): the pattern
    # /stop-zones/recommendations already uses (see _days_covered). The old
    # per-query LIMIT 50 is not reproduced, for the same reason given there:
    # coverage only asks whether ANY point is close enough, so the limit could
    # only ever hide a qualifying point, never add one.
    cover_cache: dict = {}

    def _coverage_pct(z_lat: float, z_lon: float) -> float:
        if not total_trip_days:
            return 0.0
        if "points" not in cover_cache:
            cover_cache["points"] = _cover_points(
                sorted({tid for tids in trip_day_map.values() for tid in tids}), db)
        days_covered = _days_covered(z_lat, z_lon, trip_day_map, cover_cache["points"])
        return (days_covered / total_trip_days * 100) if total_trip_days else 0.0

    items = []

    # P1 — Formalize candidate (High demand, coverage >= 60%)
    p1_zones = (
        db.query(PublishedStopZone)
        .filter(
            PublishedStopZone.route_id == "MR-001",
            PublishedStopZone.demand_tier.in_(["Critical", "High"]),
        )
        .order_by(PublishedStopZone.avg_occupancy.desc())
        .limit(5)
        .all()
    )
    for z in p1_zones:
        z_lat, z_lon = float(z.lat), float(z.lon)
        cov = _coverage_pct(z_lat, z_lon)
        if cov >= 60:
            gt_name  = _verified_stop_name(z_lat, z_lon, z.direction)
            dir_disp = "Malanday → Recto" if z.direction == "MALANDAY-RECTO" else "Recto → Malanday"
            if gt_name:
                headline_p1 = (
                    f"Formalize stop near {gt_name} — consistently high demand "
                    f"(avg {float(z.avg_occupancy or 0):.1f} pax, "
                    f"{cov:.0f}% trip-day coverage)"
                )
            else:
                headline_p1 = (
                    f"Formalize new boarding area (unverified stop, high demand) — "
                    f"avg {float(z.avg_occupancy or 0):.1f} pax, "
                    f"{cov:.0f}% trip-day coverage, {dir_disp}"
                )
            items.append({
                "priority":    1,
                "type":        "formalize",
                "headline":    headline_p1,
                "detail_link": "/admin/stop-zones",
                "cluster_id":  z.cluster_id,
                "direction":   z.direction,
            })
            break

    # P2 — Staffing signal (period + direction with avg load factor >= 85%)
    trip_ids_list = [t.trip_id for t in all_trips]
    if trip_ids_list:
        lf_rows = (
            db.query(
                GPSLog.trip_id,
                func.avg(GPSLog.occupancy_count).label("avg_occ"),
            )
            .filter(GPSLog.trip_id.in_(trip_ids_list))
            .group_by(GPSLog.trip_id)
            .all()
        )
        lf_by_trip = {r.trip_id: float(r.avg_occ or 0) for r in lf_rows}

        period_lf: dict = {}
        for trip in all_trips:
            cap     = trip.official_capacity or 26
            avg_occ = lf_by_trip.get(trip.trip_id, 0)
            lf_pct  = avg_occ / cap * 100
            if not trip.start_time:
                continue
            pht_h  = (trip.start_time + PHT_OFFSET).hour
            period = _period_local(pht_h)
            key    = (period, trip.direction or "MALANDAY-RECTO")
            period_lf.setdefault(key, []).append(lf_pct)

        best_key, best_avg = None, 0.0
        for key, vals in period_lf.items():
            avg = sum(vals) / len(vals) if vals else 0.0
            if avg > best_avg:
                best_avg, best_key = avg, key

        if best_key and best_avg >= 85:
            period_label, direction = best_key
            dir_label = "Malanday to Recto" if direction == "MALANDAY-RECTO" else "Recto to Malanday"
            n_trips   = len(period_lf[best_key])
            if best_avg > 100:
                headline_p2 = (
                    f"{period_label}, {dir_label} is running over capacity — "
                    f"avg load factor {best_avg:.1f}% across {n_trips} trips. "
                    f"Consider adding a unit or increasing frequency."
                )
            else:
                headline_p2 = (
                    f"Consider adding a unit during {period_label}, {dir_label} — "
                    f"avg load factor {best_avg:.1f}% across {n_trips} trips "
                    f"(based on trip start time)"
                )
            items.append({
                "priority":    2,
                "type":        "staffing",
                "headline":    headline_p2,
                "detail_link": "/admin/corridors",
            })

    # P3 — Consolidation candidate (Low demand, coverage >= 60%)
    p3_zones = (
        db.query(PublishedStopZone)
        .filter(
            PublishedStopZone.route_id == "MR-001",
            PublishedStopZone.demand_tier == "Normal",
        )
        .order_by(PublishedStopZone.avg_occupancy.asc())
        .limit(5)
        .all()
    )
    for z in p3_zones:
        z_lat, z_lon = float(z.lat), float(z.lon)
        cov = _coverage_pct(z_lat, z_lon)
        if cov >= 60:
            gt_name  = _verified_stop_name(z_lat, z_lon, z.direction)
            dir_disp = "Malanday → Recto" if z.direction == "MALANDAY-RECTO" else "Recto → Malanday"
            if gt_name:
                headline_p3 = (
                    f"Review stop near {gt_name} — low demand, consistently present "
                    f"(avg {float(z.avg_occupancy or 0):.1f} pax, "
                    f"{cov:.0f}% trip-day coverage)"
                )
            else:
                headline_p3 = (
                    f"Review unverified stop zone (low demand) — "
                    f"avg {float(z.avg_occupancy or 0):.1f} pax, "
                    f"{cov:.0f}% trip-day coverage, {dir_disp}"
                )
            items.append({
                "priority":    3,
                "type":        "consolidate",
                "headline":    headline_p3,
                "detail_link": "/admin/stop-zones",
                "cluster_id":  z.cluster_id,
                "direction":   z.direction,
            })
            break

    return {
        "items":        items,
        "generated_at": datetime.utcnow().isoformat() + "Z",
        "footnote":     "Staffing signals are approximated from trip start time periods, not per-stop measurements.",
    }


# ── Public: GPS path from best completed trip (per direction) ──────────────

@router.get("/public/route/{route_id}/path", tags=["Public"])
def get_route_path(
    route_id: str,
    direction: str = Query("MALANDAY-RECTO"),
    db: Session = Depends(get_db),
):
    """
    Returns the GPS track of the best completed trip for a given direction.
    Used by the map to detect direction — NOT used for the road line.
    """
    trips = _get_completed_trips(route_id, db, direction=direction)
    if not trips:
        return {"route_id": route_id, "direction": direction, "path": []}

    best_trip = None
    best_count = 0
    for trip in trips:
        count = (
            db.query(GPSLog)
            .filter(
                GPSLog.trip_id == trip.trip_id,
                GPSLog.gps_quality_flag == GPSQualityEnum.GOOD,
            )
            .count()
        )
        if count > best_count:
            best_count = count
            best_trip = trip

    if not best_trip:
        return {"route_id": route_id, "direction": direction, "path": []}

    logs = (
        db.query(GPSLog.latitude, GPSLog.longitude, GPSLog.timestamp)
        .filter(
            GPSLog.trip_id == best_trip.trip_id,
            GPSLog.gps_quality_flag == GPSQualityEnum.GOOD,
        )
        .order_by(GPSLog.timestamp)
        .all()
    )

    path = [
        {"lat": round(log.latitude, 6), "lon": round(log.longitude, 6)}
        for i, log in enumerate(logs)
        if i % 3 == 0
    ]

    return {
        "route_id":    route_id,
        "direction":   direction,
        "trip_id":     best_trip.trip_id,
        "point_count": len(path),
        "path":        path,
    }
