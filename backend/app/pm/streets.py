"""Exact street addresses for the Project map, worked out on our own server (12/29).

No address is ever sent anywhere. The US Census publishes, county by county, which
house numbers run along each block of each street (TIGER/Line ADDRFEAT, public
domain). This reads the county's file, finds the block the number is on and measures
along it, so all that leaves the server is a request for a county's file.

  site_points      one row per address looked up (migration 0182): the answer is kept,
                   the county file is thrown away
  geodata/site_points_seed.tsv.gz   the answers for the addresses on file 12/29, by
                   hashed address, so a new server doesn't download 200 counties
  fill_missing()   called when the map is built: starts `python -m app.pm.streets` as
                   its own low-priority process for addresses with no row yet, so the
                   web worker never loads a county

level: 'address' (the number falls in that street's range), 'street' (right street, but
the number isn't in the Census ranges, or the name is spelled differently: nearest
block, or the road itself when the Census has no numbers on it yet) or 'none' (not found; the map falls back to the ZIP code).
"""
import gzip
import hashlib
import logging
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import threading
import zipfile
from collections import defaultdict
from difflib import SequenceMatcher

from sqlalchemy import text

from app.pm import geo

log = logging.getLogger("pm.streets")
VER = 1                 # bump when matching changes: every row is worked out again
YEAR = 2025
URL = "https://www2.census.gov/geo/tiger/TIGER{y}/{K}/tl_{y}_{c}_{k}.zip"
MAX_COUNTIES = 40       # per run; the rest wait for the next one
NEAR = 30               # miles from the ZIP code or city: farther is another street of the same name

DIRS = {"north": "n", "south": "s", "east": "e", "west": "w", "northeast": "ne", "northwest": "nw", "southeast": "se", "southwest": "sw",
        **{d: d for d in ("n", "s", "e", "w", "ne", "nw", "se", "sw")}}
TYPES = {
    "ave": "avenue av aven", "blvd": "boulevard boul", "cir": "circle circ", "ct": "court crt", "cv": "cove", "dr": "drive drv",
    "expy": "expressway expwy", "fwy": "freeway frwy", "hwy": "highway hiway", "ln": "lane", "pkwy": "parkway pky pkway", "pl": "place",
    "plz": "plaza", "pt": "point", "rd": "road", "rdg": "ridge", "sq": "square", "st": "street str", "ter": "terrace terr", "trl": "trail",
    "tpke": "turnpike tpk", "way": "wy", "xing": "crossing", "aly": "alley", "loop": "", "pike": "", "run": "", "row": "", "path": "",
    "pass": "", "byp": "bypass", "ctr": "center", "park": "pk", "walk": "", "bnd": "bend", "xrd": "crossroad", "spur": "", "hl": "hill", "vw": "view"}
CANON = {**{k: k for k in TYPES}, **{a: k for k, v in TYPES.items() for a in v.split()}}
WORDS = {"saint": "st", "mount": "mt", "mountain": "mtn", "fort": "ft", "first": "1st", "second": "2nd", "third": "3rd", "fourth": "4th",
         "fifth": "5th", "sixth": "6th", "seventh": "7th", "eighth": "8th", "ninth": "9th", "tenth": "10th", "junior": "jr", "doctor": "dr"}
UNIT = re.compile(r"(?:\b(?:ste|suite|unit|bldg|building|apt|dock|dept|room|floor|warehouse|whse)\b|#).*$", re.I)
HWY = re.compile(
    r"\b(?:(?P<co>county (?:road|rd|hwy|highway)|co (?:rd|road|hwy)|cr)"
    r"|(?:(?:us|u s|state|st|[a-z]{2}|fm|f m|farm to market|ranch to market|rm|sh|sr)\s+)?(?:state\s+)?(?:highway|hwy|route|rte|rt)"
    r"|state (?:road|rd|spur|loop)|us|u s|fm|f m|farm to market(?: (?:road|rd))?|ranch to market(?: (?:road|rd))?|rm|sh|sr|interstate|ih|i)"
    r"\s*(?P<n>\d+[a-z]?)\b")


def norm(address):
    return re.sub(r"[^a-z0-9#]+", " ", (address or "").lower()).strip()


def key(address):
    return hashlib.sha1(norm(address).encode()).hexdigest()


# ── street names ─────────────────────────────────────────────────────────────
def street(name):
    """'W. Sam Houston Parkway North' -> (name 'samhouston', type 'pkwy', directions {'w', 'n'})."""
    s = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9/ ]+", " ", name.lower().replace("'", "").replace("u.s.", "us"))).strip()
    s = re.sub(r"\b[a-z]{2} (\d+) (?:highway|hwy)\b", r"hwy \1", s)        # 'MO - 92 Highway'
    h = HWY.search(s)
    if h and all(w in DIRS or w == "old" for w in s[: h.start()].split()):
        ds = frozenset(DIRS[w] for w in (s[: h.start()] + " " + s[h.end():]).split() if w in DIRS)
        old = "old" if re.search(r"\bold\b", s[: h.start()]) else ""
        return (old + ("cr" if h.group("co") else "hwy") + h.group("n"), "", ds)
    ws = [WORDS.get(w, CANON.get(w, w)) for w in s.split()]
    ds = set()
    if len(ws) > 2 and ws[-1] in DIRS:
        ds.add(DIRS[ws.pop()])
    ty = ws.pop() if len(ws) > 1 and ws[-1] in TYPES else ""
    if len(ws) > 1 and ws[0] in DIRS:
        ds.add(DIRS[ws.pop(0)])
    return ("".join(DIRS.get(w, w) for w in ws), ty, frozenset(ds))


def parse(address):
    """(house numbers to try, [(name, type, directions), ...] best first), or None
    when the address has no street and number."""
    a = (address or "").strip()
    m = geo.TAIL.match(a)
    parts = [p.strip(" .") for p in re.split(r"[,\n]", m.group(1) if m else a)]
    if len(parts) > 1:
        parts = parts[:-1]          # the city
    for k, p in enumerate(parts):
        p = UNIT.sub("", p).strip(" -.")
        if re.fullmatch(r"\d+ [NSEW]", p) and k + 1 < len(parts):
            p += " " + UNIT.sub("", parts[k + 1]).strip(" -.")       # '5915 E, Rosedale St'
        m = re.match(r"(\d+)(?:-(\d+))?[\s-]?([A-Za-z](?=\s))?\s+(\S.*)$", p)
        if not m:
            continue
        nums = [int(m.group(1))] + ([int(m.group(1) + m.group(2))] if m.group(2) else [])
        rest = m.group(4)
        if m.group(3) and m.group(3).lower() in "nsew":
            rest = m.group(3) + " " + rest
        ws, out = rest.split(), []
        cuts = [rest]
        for i in range(len(ws) - 1, 0, -1):     # 'Arbor Avenue Tracy', 'Ridgecrest Rd Extd': stop after the street type
            if re.sub(r"\W", "", ws[i]).lower() in CANON:
                cuts += [" ".join(ws[: i + 2])] if i + 1 < len(ws) and re.sub(r"\W", "", ws[i + 1]).lower() in DIRS else []
                cuts.append(" ".join(ws[: i + 1]))
        g = re.match(r"([NSEW]\.?|North|South|East|West)\s+\d+\s+([NSEW]\b|North|South|East|West)", rest, re.I)
        if g:
            cuts.append(g.group(0))
        for a, b in ((r"^north west\b", "NW"), (r"^north east\b", "NE"), (r"^south west\b", "SW"), (r"^south east\b", "SE"), (r"\bmt\b", "Mountain")):
            if re.search(a, rest, re.I):
                cuts.append(re.sub(a, b, cuts[0], flags=re.I))
        for c in cuts:
            s = street(c)
            if s[0] and s not in out:
                out.append(s)
        return nums, out
    return None


# ── which counties to look in ────────────────────────────────────────────────
_zc = None


def _zip_counties():
    global _zc
    if _zc is None:
        with gzip.open(os.path.join(geo.DIR, "us_zip_counties.tsv.gz"), "rt") as f:
            _zc = {ln[:5]: ln[6:].split() for ln in f}
    return _zc


def counties(address):
    """(county codes to try, likeliest first; the ZIP code's and the city's middle points).
    Both count even when they're far apart (there are two Middletown, PAs): the street
    itself settles which one is right."""
    p, zc, out = geo.split_address(address), _zip_counties(), []
    zips, _ = geo._load()
    ats = [q for q in ((zips.get(p[2]), geo.city_point(p[0], p[1])) if p else ()) if q]
    if ats and p[2]:
        out += zc.get(p[2], [])
    for q in reversed(ats):
        for z in sorted(zips, key=lambda k: (zips[k][0] - q[0]) ** 2 + (zips[k][1] - q[1]) ** 2)[:3]:
            out += zc.get(z, [])
    return list(dict.fromkeys(out))[:5], ats


# ── one county's file ────────────────────────────────────────────────────────
def download(county, folder, kind="addrfeat"):
    import httpx
    y = 2021 if county.startswith("09") else YEAR       # Connecticut's counties became planning regions in 2022
    path = os.path.join(folder, f"{county}_{kind}.zip")
    if not os.path.exists(path):
        with httpx.stream("GET", URL.format(y=y, c=county, k=kind, K=kind.upper()), timeout=120, follow_redirects=True) as r:
            r.raise_for_status()
            with open(path + ".part", "wb") as f:
                for b in r.iter_bytes(1 << 16):
                    f.write(b)
        os.replace(path + ".part", path)
    return path


def _num(b):
    d = re.sub(rb"\D", b"", b)
    return int(d) if d else None


def _table(zf, base, cols):
    """The table's rows as raw bytes, one at a time: (record number, [column, ...])."""
    with zf.open(base + ".dbf") as f:
        n, hlen, rlen = struct.unpack("<IHH", f.read(32)[4:12])
        fields, at = {}, 1
        for _ in range((hlen - 33) // 32):
            d = f.read(32)
            fields[d[:11].split(b"\0")[0].decode()] = slice(at, at + d[16])
            at += d[16]
        f.read(hlen - 32 - 32 * len(fields))
        cut = [fields[c] for c in cols]
        for rec in range(n):
            b = f.read(rlen)
            yield rec, [b[c] for c in cut]


def _shapes(zf, base, need):
    """{record: [(lat, lon), ...]} for a few records, reading the file once, front to back."""
    out, ofs, pos = {}, {}, 0
    if not need:
        return out
    with zf.open(base + ".shx") as f:
        f.read(100)
        for rec in need:
            f.read(8 * (rec - pos))
            ofs[rec] = struct.unpack(">II", f.read(8))
            pos = rec + 1
    with zf.open(base + ".shp") as f:
        at = 0
        for rec in need:
            o, ln = ofs[rec][0] * 2, ofs[rec][1] * 2
            while at < o:
                at += len(f.read(min(o - at, 1 << 16)))
            b = f.read(ln + 8)[8:]
            at += ln + 8
            parts, pts = struct.unpack("<II", b[36:44])
            v = struct.unpack(f"<{pts * 2}d", b[44 + 4 * parts:44 + 4 * parts + 16 * pts])
            out[rec] = list(zip(v[1::2], v[0::2]))
    return out


OPP = {"n": "s", "s": "n", "e": "w", "w": "e", "ne": "sw", "sw": "ne", "nw": "se", "se": "nw"}


def _dirs(a, b):
    """How two streets' directions agree: 2 the same, 1 one of them leaves some out, 0 no, -1 opposite ends."""
    return 2 if a == b else 1 if a <= b or b <= a else -1 if any(OPP[x] in b for x in a) else 0


def scan(path, wanted):
    """{address id: [candidate, ...]} for wanted = {id: (numbers, streets, zip)}. Streams
    the file: one record in memory at a time."""
    names, zips = defaultdict(list), defaultdict(list)
    for i, (nums, sts, z) in wanted.items():
        for r, s in enumerate(sts):
            names[s[0]].append((i, r, s))
        zips[z or ""].append((i, sts[0]))
    cand, seen, near = defaultdict(list), {}, {}

    def alike(a, b):        # a spelling mistake: almost the same name
        if (a, b) not in near:
            near[a, b] = 0 if abs(len(a) - len(b)) > 2 or a[:1] != b[:1] or re.search(r"\d", a + b) else SequenceMatcher(None, a, b).ratio()
        return near[a, b]

    with zipfile.ZipFile(path) as zf:
        base = next(n for n in zf.namelist() if n.endswith(".dbf"))[:-4]
        for rec, (raw, zl, zr, *hn) in _table(zf, base, ("FULLNAME", "ZIPL", "ZIPR", "LFROMHN", "LTOHN", "RFROMHN", "RTOHN")):
            s = seen.get(raw)
            if s is None:
                s = seen[raw] = street(raw.decode("utf-8", "replace").strip())
            hits = [(i, r, a, 1.0) for i, r, a in names.get(s[0], ())]
            zl, zr = zl.decode().strip(), zr.decode().strip()
            if len(s[0]) > 4:
                got = {h[0] for h in hits}
                for z in {zl, zr} - {""}:
                    hits += [(i, 0, a, q) for i, a in zips.get(z, ()) if i not in got for q in [alike(a[0], s[0])] if q >= 0.84]
            if not hits:
                continue
            for i, r, a, q in hits:
                nums, _, z = wanted[i]
                for side, lo, hi, sz in (("L", _num(hn[0]), _num(hn[1]), zl), ("R", _num(hn[2]), _num(hn[3]), zr)):
                    if lo is None or hi is None:
                        continue
                    gap, num = min((max(min(lo, hi) - x, x - max(lo, hi), 0), x) for x in nums)
                    ty = 2 if a[1] == s[1] else 1 if not a[1] or not s[1] else 0
                    di = _dirs(a[2], s[2])
                    if di < 0 and num > 2000:       # 4400 E Bardin is miles from 4400 W Bardin
                        continue
                    par = lo % 2 != hi % 2 or lo % 2 == num % 2
                    same = q == 1 and ty > 0 and di > 0
                    ok = gap == 0 and same
                    score = (100 if ok else 0) + (40 if gap == 0 else -min(gap, 4000) / 100) + (30 if z and sz == z else 0) \
                        + 6 * ty + 6 * di + (3 if par else 0) + 40 * (q - 1) - 2 * r
                    cand[i].append((score, ok, gap, rec, side, lo, hi, num, sz == z and bool(z), same, raw.decode("utf-8", "replace").strip()))
        cand = {i: sorted(cs, reverse=True)[:60] for i, cs in cand.items()}
        shape = _shapes(zf, base, sorted({c[3] for cs in cand.values() for c in cs}))
    return {i: [(*c, shape[c[3]]) for c in cs] for i, cs in cand.items()}


def _off(p, ats):
    """Miles from the ZIP code's middle or the city's, whichever is closer."""
    return min(geo.miles(p, q) for q in ats)


def scan_roads(path, wanted):
    """For streets with no house numbers in the Census file (new industrial parks): the
    road itself, from the county's list of every road. wanted = {id: (numbers, streets, points)}."""
    names = defaultdict(list)
    for i, (_, sts, ats) in wanted.items():
        for r, s in enumerate(sts):
            names[s[0]].append((i, r, s, ats))
    cand, seen, out = defaultdict(list), {}, {}
    with zipfile.ZipFile(path) as zf:
        base = next(n for n in zf.namelist() if n.endswith(".dbf"))[:-4]
        for rec, (raw,) in _table(zf, base, ("FULLNAME",)):
            s = seen.get(raw)
            if s is None:
                s = seen[raw] = street(raw.decode("utf-8", "replace").strip())
            for i, r, a, ats in names.get(s[0], ()):
                if (a[1] == s[1] or not a[1] or not s[1]) and _dirs(a[2], s[2]) >= 0:
                    cand[i].append((r, rec, raw.decode("utf-8", "replace").strip(), ats))
        shape = _shapes(zf, base, sorted({c[1] for cs in cand.values() for c in cs}))
    for i, cs in cand.items():
        best_ = None
        for r, rec, name, ats in cs:
            pts = shape[rec]
            size = sum(geo.miles(p, q) for p, q in zip(pts, pts[1:]))
            p = min(pts, key=lambda p: _off(p, ats)) if size > 3 else along(pts, 0.5, "L", 0)
            d = _off(p, ats)
            if d <= 10 and (best_ is None or (r, d) < best_[0]):
                best_ = ((r, d), {"level": "street", "lat": round(p[0], 6), "lon": round(p[1], 6), "street": name[:120]})
        if best_:
            out[i] = best_[1]
    return out


def along(pts, t, side, off=25):
    """The point a fraction t along a line, `off` metres to its left or right."""
    kx = math.cos(math.radians(pts[0][0])) * 111320
    seg = [math.hypot((b[1] - a[1]) * kx, (b[0] - a[0]) * 110570) for a, b in zip(pts, pts[1:])]
    want = max(0.0, min(1.0, t)) * sum(seg)
    for (a, b), d in zip(zip(pts, pts[1:]), seg):
        if d and (want <= d + 1e-6):
            q = want / d
            dx, dy = (b[1] - a[1]) * kx / d, (b[0] - a[0]) * 110570 / d
            nx, ny = (-dy, dx) if side == "L" else (dy, -dx)
            return (a[0] + (b[0] - a[0]) * q + ny * off / 110570, a[1] + (b[1] - a[1]) * q + nx * off / kx)
        want -= d
    return pts[-1]


def best(cands, ats):
    """The winning block for one address, or None. ats = its ZIP code and city points."""
    out = []
    for score, ok, gap, _, side, lo, hi, num, same_zip, same, name, pts in cands:
        p = along(pts, (num - lo) / (hi - lo) if hi != lo else 0.5, side)
        d = _off(p, ats)
        if d > NEAR or (gap and not (same_zip and gap <= 2000) and not (d < 8 and gap <= 300)) or (not ok and not same_zip and d > 6):
            continue
        out.append((score - d * 1.5, {"level": "address" if ok else "street", "lat": round(p[0], 6), "lon": round(p[1], 6), "street": f"{lo}-{hi} {name}"[:120], "loose": not same}))
    return max(out, key=lambda x: x[0]) if out else None


def resolve(addresses, folder, max_counties=None, say=log.info):
    """{address: {level, lat, lon, street}}; an address whose county couldn't be
    downloaded is left out, to be tried again."""
    todo, done, failed = {}, {}, set()
    for a in addresses:
        cs, ats = counties(a)
        p = parse(a)
        if not p or not cs:
            done[a] = (0, {"level": "none"})
        else:
            todo[a] = (p, cs, ats)
    used, short = set(), set()
    for rnd in range(5):
        by = defaultdict(list)
        for a, (p, cs, ats) in todo.items():
            if rnd < len(cs) and not (a in done and done[a][1]["level"] == "address"):
                by[cs[rnd]].append(a)
        for c, group in sorted(by.items()):
            if max_counties and c not in used and len(used) >= max_counties:
                short.update(group)
                continue
            used.add(c)
            try:
                got = scan(download(c, folder), {a: (*todo[a][0], (geo.split_address(a) or (0, 0, None))[2]) for a in group})
            except Exception as e:  # noqa: BLE001 - one bad county file shouldn't stop the rest
                say("county %s: %s", c, type(e).__name__)
                failed.update(group)
                continue
            for a, cs in got.items():
                b = best(cs, todo[a][2])
                if b and (a not in done or b[0] > done[a][0]):
                    done[a] = b
    # no house numbers on file for the street, or only one with another type or direction: look for the road
    left = [a for a in todo if a not in failed and a not in short and (a not in done or done[a][1].get("loose"))]
    for rnd in range(2):
        by = defaultdict(list)
        for a in left:
            if rnd < len(todo[a][1]) and (a not in done or done[a][1].get("loose")):
                by[todo[a][1][rnd]].append(a)
        for c, group in sorted(by.items()):
            try:
                for a, r in scan_roads(download(c, folder, "roads"), {a: (*todo[a][0], todo[a][2]) for a in group}).items():
                    done[a] = (0, r)
            except Exception as e:  # noqa: BLE001
                say("county %s roads: %s", c, type(e).__name__)
                failed.update(a for a in group if a not in done)
    for a in todo:
        if a not in done and a not in failed and a not in short:
            done[a] = (0, {"level": "none"})
    return {a: r for a, (_, r) in done.items() if r["level"] == "address" or a not in failed | short}


# ── the table ────────────────────────────────────────────────────────────────
def points(conn, addresses):
    """{address: {level, lat, lon}} for the ones looked up already, and the list of the rest."""
    keys = {a: key(a) for a in addresses}
    rows = {r["address_key"]: r for r in conn.execute(text("SELECT address_key, level, lat, lon, ver, tries, checked_at > NOW() - INTERVAL 1 DAY AS recent FROM site_points")).mappings()}
    out, missing = {}, []
    for a, k in keys.items():
        r = rows.get(k)
        if r and r["ver"] == VER and r["level"]:
            if r["level"] != "none":
                out[a] = {"level": r["level"], "lat": float(r["lat"]), "lon": float(r["lon"])}
        elif not (r and r["ver"] == VER and r["recent"]) and not (r and r["ver"] == VER and r["tries"] >= 8):
            missing.append(a)       # a failed download is tried again the next day, up to 8 times
    return out, missing


def _save(conn, a, r):
    conn.execute(text("""
        INSERT INTO site_points (address_key, address, level, lat, lon, street, ver, tries, checked_at)
        VALUES (:k, :a, :level, :lat, :lon, :street, :v, 1, NOW())
        ON DUPLICATE KEY UPDATE level = VALUES(level), lat = VALUES(lat), lon = VALUES(lon), street = VALUES(street),
          tries = IF(ver = VALUES(ver), tries + 1, 1), ver = VALUES(ver), checked_at = NOW()"""),
        {"k": key(a), "a": a[:400], "level": r.get("level"), "lat": r.get("lat"), "lon": r.get("lon"), "street": r.get("street"), "v": VER})


SEED = os.path.join(geo.DIR, "site_points_seed.tsv.gz")


def from_seed(conn, addresses):
    """Save the shipped answers for these addresses; returns the ones it didn't have."""
    if not addresses or not os.path.exists(SEED):
        return addresses
    with gzip.open(SEED, "rt") as f:
        if f.readline().strip() != f"v{VER}":
            return addresses
        seed = {r[0]: r for r in (ln.rstrip("\n").split("\t") for ln in f)}
    left = []
    for a in addresses:
        r = seed.get(key(a))
        if r:
            _save(conn, a, {"level": r[1], "lat": r[2] or None, "lon": r[3] or None})
        else:
            left.append(a)
    return left


_running = threading.Lock()


def fill_missing(then=None):
    """Look up the new addresses in a separate low-priority process, without waiting."""
    if not _running.acquire(blocking=False):
        return
    def run():
        try:
            nice = ["nice", "-n", "19"] if os.name == "posix" else []
            subprocess.run([*nice, sys.executable, "-m", "app.pm.streets"], timeout=3600, check=False)
            if then:
                then()
        except Exception as e:  # noqa: BLE001
            log.warning("street lookup: %s", type(e).__name__)
        finally:
            _running.release()
    threading.Thread(target=run, daemon=True, name="site-points").start()


def main():
    from app.db import engine
    from app.pm.map import _sites
    with engine.connect() as c:
        if not c.execute(text("SELECT GET_LOCK('site_points', 0)")).scalar():
            return      # another web worker is on it
        try:
            _, missing = points(c, sorted({a for s in _sites(c).values() for a in s}))
            if not missing:
                return
            with tempfile.TemporaryDirectory() as tmp:
                got = resolve(missing, tmp, MAX_COUNTIES)
            for a in missing:
                _save(c, a, got.get(a) or {})
            c.commit()
            print(f"site points: {len(got)} of {len(missing)} new addresses looked up", flush=True)
        finally:
            c.execute(text("SELECT RELEASE_LOCK('site_points')"))


if __name__ == "__main__":
    main()
