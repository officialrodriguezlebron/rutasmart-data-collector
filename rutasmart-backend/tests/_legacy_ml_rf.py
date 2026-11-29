"""Pre-hardening ML random forest endpoint, copied verbatim from
app/routes/ml_random_forest.py at the commit before R9 (one GPS log query per
trip, its own SessionLocal). Only the route decorator is dropped, and the
module globals _rf_model and _gt_*_rad are read through the live module
(`_mod.`) because this copy lives outside it. Used solely
as the reference in test_hardening_ml_equivalence.py.
"""
from typing import List

import numpy as np
from fastapi import HTTPException

from app.routes.ml_random_forest import (
    RFRequest, RFResult, _EPS_M, _MIN_SAMPLES, _PERIOD_HOUR, _StopClusterOut,
    _ensure_ground_truth, _ensure_model, _nearest_stop_dist, logger,
)
from app.routes import ml_random_forest as _mod


def run_ml_random_forest(body: RFRequest) -> RFResult:
    """
    Random Forest stop classifier — 4th algorithm variant.

    Runs Vanilla DBSCAN to detect spatial clusters, then uses the trained
    Random Forest to keep only clusters that are genuine bus stops.
    Supply trip_id for single-trip analysis, direction for all COMPLETED
    trips in one corridor, or omit both for all COMPLETED trips.
    """
    # ── Load artefacts (lazy, cached after first call) ────────────────────────
    try:
        _ensure_model()
        _ensure_ground_truth()
    except (FileNotFoundError, RuntimeError) as exc:
        raise HTTPException(status_code=503, detail=str(exc))

    from app.database import SessionLocal
    from app.models.gps_log import GPSLog
    from app.models.trip import Trip, TripStatusEnum
    from app.analytics.algorithms import GPSPoint, run_dbscan

    db = SessionLocal()
    try:
        trips_q = db.query(Trip).filter(Trip.status == TripStatusEnum.COMPLETED)
        if body.trip_id:
            trips_q = trips_q.filter(Trip.trip_id == body.trip_id)
        elif body.direction in ("MALANDAY-RECTO", "RECTO-MALANDAY"):
            trips_q = trips_q.filter(Trip.direction == body.direction)
        trips = trips_q.all()

        if not trips:
            raise HTTPException(status_code=404, detail="No COMPLETED trips found for the given filter.")

        cap       = trips[0].official_capacity or 26
        direction = trips[0].direction

        # ── Pool GPS points ───────────────────────────────────────────────────
        all_points: List[GPSPoint] = []
        for trip in trips:
            logs = db.query(GPSLog).filter(GPSLog.trip_id == trip.trip_id).all()
            for log in logs:
                all_points.append(GPSPoint(
                    log_id=str(log.log_id),
                    trip_id=log.trip_id,
                    latitude=float(log.latitude),
                    longitude=float(log.longitude),
                    accuracy=float(log.accuracy),
                    gps_quality_flag=str(
                        log.gps_quality_flag.value
                        if hasattr(log.gps_quality_flag, "value")
                        else log.gps_quality_flag
                    ),
                    occupancy_count=int(log.occupancy_count),
                    timestamp=log.timestamp,
                ))

        if not all_points:
            raise HTTPException(status_code=404, detail="No GPS logs found for selected trips.")

        # ── Vanilla DBSCAN ────────────────────────────────────────────────────
        dbscan_res = run_dbscan(all_points, cap, eps_m=_EPS_M, min_samples=_MIN_SAMPLES)
        raw_clusters = dbscan_res["clusters"]
        rf_clusters_in = len(raw_clusters)

        trip_id_out = body.trip_id or f"pooled:{direction}"

        if not raw_clusters:
            return RFResult(
                trip_id=trip_id_out,
                clusters=[],
                noise_ratio=dbscan_res["noise_ratio"],
                eps_m=_EPS_M,
                min_samples=_MIN_SAMPLES,
                total_input=dbscan_res["total_input"],
                dbscan_input=dbscan_res["dbscan_input"],
                noise_points=dbscan_res["noise_points"],
                moving_excluded=dbscan_res.get("moving_excluded", 0),
            )

        # ── Select ground truth array for this direction ──────────────────────
        gt_rad   = _mod._gt_fwd_rad if direction == "MALANDAY-RECTO" else _mod._gt_ret_rad
        dir_enc  = 0 if direction == "MALANDAY-RECTO" else 1

        # ── Build RF feature matrix — one row per cluster centroid ────────────
        feature_rows: List[List[float]] = []
        for c in raw_clusters:
            hour     = _PERIOD_HOUR.get(c.peak_period, 8)
            dist_m   = _nearest_stop_dist(c.centroid_lat, c.centroid_lon, gt_rad)
            feature_rows.append([c.centroid_lat, c.centroid_lon, hour, dir_enc, dist_m])

        X = np.array(feature_rows, dtype=float)

        # ── RF inference ──────────────────────────────────────────────────────
        try:
            preds  = _mod._rf_model.predict(X)
            probas = _mod._rf_model.predict_proba(X)[:, 1]
        except Exception as exc:
            logger.error("RF prediction failed: %s", exc, exc_info=True)
            raise HTTPException(status_code=500, detail=f"RF prediction error: {exc}")

        # ── Keep only is_stop = 1 clusters ────────────────────────────────────
        valid: List[_StopClusterOut] = []
        for c, pred, prob in zip(raw_clusters, preds, probas):
            if pred == 1:
                valid.append(_StopClusterOut(
                    cluster_id=c.cluster_id,
                    centroid_lat=c.centroid_lat,
                    centroid_lon=c.centroid_lon,
                    point_count=c.point_count,
                    avg_occupancy=c.avg_occupancy,
                    max_occupancy=c.max_occupancy,
                    demand_tier=c.demand_tier,
                    peak_period=c.peak_period,
                    load_factor_pct=c.load_factor_pct,
                    noise_ratio_pct=c.noise_ratio_pct,
                    avg_velocity_ms=c.avg_velocity_ms,
                    cluster_type=c.cluster_type,
                    rf_confidence=round(float(prob), 4),
                ))

        return RFResult(
            trip_id=trip_id_out,
            clusters=valid,
            noise_ratio=dbscan_res["noise_ratio"],
            eps_m=_EPS_M,
            min_samples=_MIN_SAMPLES,
            total_input=dbscan_res["total_input"],
            dbscan_input=dbscan_res["dbscan_input"],
            noise_points=dbscan_res["noise_points"],
            moving_excluded=dbscan_res.get("moving_excluded", 0),
            rf_clusters_in=rf_clusters_in,
            rf_clusters_out=len(valid),
        )

    except HTTPException:
        raise
    except Exception as exc:
        logger.error("ml-random-forest endpoint error: %s", exc, exc_info=True)
        raise HTTPException(status_code=500, detail=f"Internal error: {exc}")
    finally:
        db.close()
