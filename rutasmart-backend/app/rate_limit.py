"""Rate limiting: one shared limiter, identity keys, and a 429 with Retry-After.

One Limiter instance
--------------------
Every router used to build its own ``Limiter``. Each instance keeps its own
in-memory counters, while the 429 handler reads ``request.app.state.limiter``,
which is a different instance from the one that refused the request, so it
could never say how long the caller should wait. Sharing one instance keeps
every limit exactly as it was (limits are still scoped per endpoint), and lets
the handler read the real window to fill in Retry-After.

GPS identity
------------
Field devices commonly share an IP: several conductors behind one carrier NAT,
or every client behind the hosting proxy. Keying GPS limits by IP put them all
in one bucket. GPS limits are therefore keyed by the strongest identity the
request carries:

    1. signed session token   -> user id   (plus device id, when sent)
    2. X-Device-Id header      -> device id
    3. client address          -> fallback only

The token is verified here only to choose a bucket. Authorisation is still
decided by ``require_role`` on the route; an unverifiable token simply falls
through to the next identity, never to a more generous one.
"""
from __future__ import annotations

import math
import os
import re
import time
from typing import Optional

from fastapi import Request
from fastapi.responses import JSONResponse
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

from app.security import try_verify_token


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int) -> int:
    try:
        v = int(os.getenv(name, "").strip())
        return v if v > 0 else default
    except ValueError:
        return default


# ── Configuration (read at import; restart to change) ────────────────────────
# Live logging posts once every 3 s, i.e. 20 requests/minute per device. 30
# leaves headroom for jitter without letting one device flood the endpoint.
GPS_RATE_LIMIT_PER_MINUTE = _env_int("GPS_RATE_LIMIT_PER_MINUTE", 30)
# The offline queue sends at most one batch at a time and waits for the answer,
# so a draining device needs a handful of batches a minute, not dozens.
GPS_BATCH_RATE_LIMIT_PER_MINUTE = _env_int("GPS_BATCH_RATE_LIMIT_PER_MINUTE", 12)
# Per-user ceiling across all of a user's devices. The device buckets above
# are keyed partly by a client-chosen header, so a signed-in user could get a
# fresh bucket by sending a new X-Device-Id on every request. This second
# limit is keyed by the token user alone, so rotating the header gains
# nothing beyond it. 3x the device limit lets one conductor use up to three
# phones at full rate.
GPS_USER_RATE_LIMIT_PER_MINUTE = _env_int(
    "GPS_USER_RATE_LIMIT_PER_MINUTE", 3 * GPS_RATE_LIMIT_PER_MINUTE)
GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE = _env_int(
    "GPS_BATCH_USER_RATE_LIMIT_PER_MINUTE", 3 * GPS_BATCH_RATE_LIMIT_PER_MINUTE)
GPS_BATCH_MAX_SIZE = _env_int("GPS_BATCH_MAX_SIZE", 100)
GPS_RATE_LIMIT_ENABLED = _env_bool("GPS_RATE_LIMIT_ENABLED", True)

# Analytics and admin limits (P1-6). The defaults are the values that were
# hard-coded before, so behaviour is unchanged unless the env says otherwise.
#   ANALYTICS            per-trip reads (logs, quality, dbscan, ...)    20/min
#   ANALYTICS_RUN_ALL    per-trip run-all, overlap                       10/min
#   HEAVY_ANALYTICS      merged, sensitivity, evaluate; and (hardening
#                        R2-R4) publish-stops, ml-random-forest, import    5/min
#   ADMIN_HEAVY          recommendations, action-items, preview-stops,
#                        aggregate: previously unlimited                 20/min
API_RATE_LIMIT_ENABLED = _env_bool("API_RATE_LIMIT_ENABLED", True)
ANALYTICS_RATE_LIMIT_PER_MINUTE = _env_int("ANALYTICS_RATE_LIMIT_PER_MINUTE", 20)
ANALYTICS_RUN_ALL_RATE_LIMIT_PER_MINUTE = _env_int("ANALYTICS_RUN_ALL_RATE_LIMIT_PER_MINUTE", 10)
HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE = _env_int("HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE", 5)
ADMIN_HEAVY_RATE_LIMIT_PER_MINUTE = _env_int("ADMIN_HEAVY_RATE_LIMIT_PER_MINUTE", 20)

ANALYTICS_LIMIT = "%d/minute" % ANALYTICS_RATE_LIMIT_PER_MINUTE
ANALYTICS_RUN_ALL_LIMIT = "%d/minute" % ANALYTICS_RUN_ALL_RATE_LIMIT_PER_MINUTE
HEAVY_ANALYTICS_LIMIT = "%d/minute" % HEAVY_ANALYTICS_RATE_LIMIT_PER_MINUTE
ADMIN_HEAVY_LIMIT = "%d/minute" % ADMIN_HEAVY_RATE_LIMIT_PER_MINUTE

limiter = Limiter(key_func=get_remote_address)

_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{3,64}$")


def gps_limits_disabled() -> bool:
    """slowapi ``exempt_when``: evaluated per request, so tests can toggle it."""
    return not GPS_RATE_LIMIT_ENABLED


def _bearer_user(request: Request) -> Optional[str]:
    auth = request.headers.get("authorization") or ""
    scheme, _, raw = auth.partition(" ")
    if scheme.lower() != "bearer" or not raw.strip():
        return None
    payload = try_verify_token(raw.strip())
    return payload.user_id if payload else None


def _device(request: Request) -> Optional[str]:
    dev = (request.headers.get("x-device-id") or "").strip()
    return dev if _DEVICE_ID_RE.match(dev) else None


def gps_identity(request: Request) -> str:
    """Rate-limit bucket for GPS uploads: user, then device, then IP."""
    user, device = _bearer_user(request), _device(request)
    if user and device:
        return "user:%s|device:%s" % (user, device)
    if user:
        return "user:%s" % user
    if device:
        return "device:%s" % device
    return "ip:%s" % get_remote_address(request)


def api_limits_disabled() -> bool:
    """slowapi ``exempt_when`` for the analytics and admin limits."""
    return not API_RATE_LIMIT_ENABLED


def api_identity(request: Request) -> str:
    """Bucket for analytics and admin limits: the signed-in user, else IP.

    These routes all require a role, so a real caller always has a token.
    Keying by user means two admins never share a bucket, even when the
    hosting proxy makes every request arrive from the same address.
    """
    user = _bearer_user(request)
    if user:
        return "user:%s" % user
    return "ip:%s" % get_remote_address(request)


def gps_user_identity(request: Request) -> str:
    """Bucket for the per-user ceiling: the token user, ignoring X-Device-Id.

    Without a verifiable token it uses the same key as ``gps_identity``, so
    unauthenticated callers are not given a second, separate bucket.
    """
    user = _bearer_user(request)
    if user:
        return "alluser:%s" % user
    return gps_identity(request)


def _retry_after_seconds(request: Request, exc: RateLimitExceeded) -> int:
    """Seconds until the refusing window resets, from the shared limiter.

    Falls back to the full window length when the window cannot be read, which
    is an upper bound for the default fixed-window strategy, never too short.
    """
    window = None
    view = getattr(request.state, "view_rate_limit", None)
    if view:
        item, args = view
        try:
            reset_at, _remaining = limiter.limiter.get_window_stats(item, *args)
            window = reset_at - time.time()
        except Exception:  # storage unavailable: use the safe upper bound
            window = None
    if window is None:
        try:
            window = exc.limit.limit.get_expiry()
        except Exception:
            window = 60
    return max(1, int(math.ceil(window)))


def rate_limit_exceeded_handler(request: Request, exc: RateLimitExceeded) -> JSONResponse:
    """429 with a Retry-After header the client can act on."""
    retry = _retry_after_seconds(request, exc)
    return JSONResponse(
        {"error": "Rate limit exceeded: %s" % exc.detail, "retry_after_seconds": retry},
        status_code=429,
        headers={"Retry-After": str(retry)},
    )
