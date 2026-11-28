"""Small in-process TTL cache shared by request handlers.

Used by the public live route (app/public_live.py) and the analytics cache
(app/analytics_cache.py). Deliberately not a general caching layer:

  * values live in this process only (one uvicorn process at thesis scale);
  * a per-key lock makes simultaneous misses for the same key wait for one
    computation instead of each starting their own (request coalescing);
  * the number of keys is bounded, because keys come from request
    parameters and anyone can send endless distinct ones;
  * a computation that raises is never stored, so an error is not cached.
"""
from __future__ import annotations

import threading
import time
from typing import Callable, Dict, Hashable, Tuple


class SharedTTLCache:
    """TTL cache with per-key coalescing and a key bound.

    when_full
        "skip"   past ``max_keys`` a new key is computed but not stored, so
                 a flood of made-up keys cannot push out the real ones
                 (public endpoint, one important key).
        "evict"  the entry closest to expiry is dropped to make room
                 (analytics, many legitimate keys, the newest matter most).
    """

    def __init__(self, ttl_seconds: float, clock: Callable[[], float] = time.monotonic,
                 max_keys: int = 64, when_full: str = "skip"):
        if when_full not in ("skip", "evict"):
            raise ValueError("when_full must be 'skip' or 'evict'")
        self.ttl = ttl_seconds
        self.clock = clock
        self.max_keys = max_keys
        self.when_full = when_full
        self._data: Dict[Hashable, Tuple[float, object]] = {}
        self._locks: Dict[Hashable, threading.Lock] = {}
        self._guard = threading.Lock()

    def _store(self, key: Hashable, value: object) -> None:
        """Drop expired entries and idle locks, then cache if there is room."""
        now = self.clock()
        with self._guard:
            for k in [k for k, (exp, _) in self._data.items() if exp <= now]:
                del self._data[k]
            for k in [k for k, lk in self._locks.items()
                      if k not in self._data and k != key and not lk.locked()]:
                del self._locks[k]
            if key not in self._data and len(self._data) >= self.max_keys:
                if self.when_full == "skip":
                    return
                oldest = min(self._data, key=lambda k: self._data[k][0])
                del self._data[oldest]
            self._data[key] = (now + self.ttl, value)

    def get(self, key: Hashable, compute: Callable[[], object]) -> Tuple[object, bool]:
        """(value, hit). A TTL of 0 disables caching."""
        if self.ttl <= 0 or self.max_keys <= 0:
            return compute(), False
        hit = self._data.get(key)
        if hit and self.clock() < hit[0]:
            return hit[1], True
        with self._guard:
            lock = self._locks.setdefault(key, threading.Lock())
        with lock:
            hit = self._data.get(key)          # another thread may have filled it
            if hit and self.clock() < hit[0]:
                return hit[1], True
            value = compute()
            self._store(key, value)
            return value, False

    def clear(self) -> None:
        with self._guard:
            self._data.clear()
            self._locks.clear()

    def __len__(self) -> int:
        return len(self._data)
