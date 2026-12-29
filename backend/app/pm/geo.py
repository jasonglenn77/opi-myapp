"""Where a job site is, worked out inside the app (12/29, Project map).

Nothing is sent to a mapping service: a job's address or customer never leaves the
app. A ZIP code gives the middle of its ZIP area; without one, the middle of the
city. Points come from the US Census 2024 gazetteer (public domain), kept in
geodata/ and rebuilt by scripts/build-geo-data.py.
"""
import gzip
import math
import os
import re

DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "geodata")
_zips, _places = None, None
TAIL = re.compile(r"^(.*?)[,.]?\s+([A-Za-z]{2})\.?(?:\s+(\d{4,5})(?:-\d{4})?)?\s*$", re.S)
STATES = {"AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI",
          "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT",
          "VA", "WA", "WV", "WI", "WY", "PR"}
WORDS = {"st": "saint", "ste": "sainte", "ft": "fort", "mt": "mount", "n": "north", "s": "south", "e": "east", "w": "west", "twp": "", "township": "", "hts": "heights"}
SHORT = {"okc": "oklahomacity", "slc": "saltlakecity", "dfw": "grapevine", "nyc": "newyork"}


def city_key(name):
    """'Ft. Worth' and 'Fort Worth' are the same city."""
    ws = re.sub(r"[^a-z0-9 ]", "", re.sub(r"[-/.]", " ", (name or "").lower())).split()
    if len(ws) == 1 and ws[0] in SHORT:
        return SHORT[ws[0]]
    return "".join(WORDS.get(w, w) for w in ws)


def _load():
    global _zips, _places
    if _places is None:
        z, p = {}, {}
        with gzip.open(os.path.join(DIR, "us_zips.tsv.gz"), "rt") as f:
            for ln in f:
                k, a, b = ln.rstrip("\n").split("\t")
                z[k] = (float(a), float(b))
        with gzip.open(os.path.join(DIR, "us_places.tsv.gz"), "rt") as f:
            for ln in f:
                s, c, a, b = ln.rstrip("\n").split("\t")
                p[(s, c)] = (float(a), float(b))
        _zips, _places = z, p
    return _zips, _places


def miles(a, b):
    la, lb = math.radians(a[0]), math.radians(b[0])
    h = math.sin((lb - la) / 2) ** 2 + math.cos(la) * math.cos(lb) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    return 7918 * math.asin(math.sqrt(h))


def split_address(address):
    """'140 Main St, Ennis, TX 75119' -> ('Ennis', 'TX', '75119')."""
    m = TAIL.match((address or "").strip())
    if not m or m.group(2).upper() not in STATES:
        return None
    city = re.split(r"[,\n]", m.group(1))[-1].strip(" .,-")
    z = m.group(3)
    return city, m.group(2).upper(), (z.zfill(5) if z else None)


def city_point(city, state):
    _, places = _load()
    k = city_key(city)
    if (state, k) in places:
        return places[(state, k)]
    # "4100 Main Street Dallas": the street runs into the city, so try the last words
    ws = (city or "").split()
    for n in (3, 2, 1):
        if len(ws) > n and (state, city_key(" ".join(ws[-n:]))) in places:
            return places[(state, city_key(" ".join(ws[-n:])))]
    return None


def locate(address, near=None):
    """{lat, lon, by: 'zip' | 'city', city, state} or None. When the ZIP is more than
    60 miles from the city, one of them is a typing mistake: the ZIP wins if it's by
    `near` (the city in the project's name), otherwise the city does."""
    p = split_address(address)
    if not p:
        return None
    zips, _ = _load()
    city, state, z = p
    zp, cp = zips.get(z) if z else None, city_point(city, state)
    if zp and (not cp or miles(zp, cp) <= 60 or (near and miles(zp, (near["lat"], near["lon"])) <= 60)):
        if cp and miles(zp, cp) > 60:
            state = near["state"]
        return {"lat": zp[0], "lon": zp[1], "by": "zip", "city": city, "state": state, "zip": z}
    if cp:
        return {"lat": cp[0], "lon": cp[1], "by": "city", "city": city, "state": state, "zip": z}
    return None


def from_name(name):
    """'7412 - Oh My Mahjong - Lewisville, TX' -> the city in the project's name."""
    m = re.search(r"-\s*([A-Za-z][A-Za-z .'&]+?)\s*[,.]\s*([A-Z]{2})\b", name or "")
    while m:   # the last one wins
        nxt = re.search(r"-\s*([A-Za-z][A-Za-z .'&]+?)\s*[,.]\s*([A-Z]{2})\b", name[m.end():])
        if not nxt:
            break
        m = nxt
    return locate(f"{m.group(1)}, {m.group(2)}") if m else None
