"""Stale-while-revalidate cache for slow summary numbers (perf, 2026-12-08).

Prod runs one web process on a small server, so a page that rebuilds several
full lists just to show a few tiles (the Financials Today tab) makes every other
page wait. Summary numbers that can be a few minutes old go through get():

  * fresh (younger than ttl): returned as is;
  * stale: returned at once, and ONE background thread rebuilds it;
  * missing: built now (first call after a restart; warm() avoids even that).

Values live in this process only and are lost on restart (warm() at startup).
Never use it for lists people edit and expect to see change straight away.
"""
import threading
import time

_lock = threading.Lock()
_store = {}      # key -> (built_at, value)
_busy = set()    # keys being rebuilt in the background


def _build(key, fn):
    v = fn()
    _store[key] = (time.time(), v)
    return v


def _refresh_bg(key, fn):
    with _lock:
        if key in _busy:
            return
        _busy.add(key)

    def run():
        try:
            _build(key, fn)
        except Exception:
            pass
        finally:
            with _lock:
                _busy.discard(key)
    threading.Thread(target=run, daemon=True).start()


def get(key, ttl, fn):
    """(value, built_at epoch seconds)."""
    hit = _store.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1], hit[0]
    if hit:
        _refresh_bg(key, fn)
        return hit[1], hit[0]
    _build(key, fn)
    at, v = _store[key]
    return v, at


def warm(key, fn):
    _refresh_bg(key, fn)
