"""Rebuild backend/app/pm/geodata/*.tsv.gz (the Project map's offline ZIP and city points).

Source: US Census Bureau 2024 Gazetteer files (public domain):
  https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/
  2024_Gaz_zcta_national.zip, 2024_Gaz_place_national.zip, 2024_Gaz_cousubs_national.zip
and which counties each ZIP code is in:
  https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_county20_natl.txt
Download and unzip them into a folder, then:  python scripts/build-geo-data.py <folder>
Only needed when the Census adds ZIPs worth having. (site_points_seed.tsv.gz, the exact
points, is not made here: see app/pm/streets.py.)
"""
import csv, gzip, importlib.util, os, sys

src = sys.argv[1]
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
spec = importlib.util.spec_from_file_location("geo", os.path.join(root, "backend/app/pm/geo.py"))
geo = importlib.util.module_from_spec(spec); spec.loader.exec_module(geo)
out = os.path.join(root, "backend/app/pm/geodata")
os.makedirs(out, exist_ok=True)
# states where towns are county subdivisions, not Census "places" (Hopedale, MA)
TOWN_STATES = set("CT ME MA NH NJ NY PA RI VT MI MN WI".split())
LSAD = (" city and borough", " consolidated government", " metropolitan government", " metro government", " unified government",
        " charter township", " urban county", " municipality", " plantation", " township", " village", " borough", " city", " town", " CDP", " gore")


def rows(name):
    with open(os.path.join(src, name), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter="\t"):
            yield {k.strip(): (v or "").strip() for k, v in r.items() if k}


def write(name, lines):
    with open(os.path.join(out, name), "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, compresslevel=9) as f:
        f.write("\n".join(lines).encode())
    print(name, len(lines), os.path.getsize(os.path.join(out, name)), "bytes")


pt = lambda r: f"{float(r['INTPTLAT']):.3f}\t{float(r['INTPTLONG']):.3f}"
write("us_zips.tsv.gz", sorted(f"{r['GEOID']}\t{pt(r)}" for r in rows("2024_Gaz_zcta_national.txt")))
cty = {}
with open(os.path.join(src, "tab20_zcta520_county20_natl.txt"), encoding="utf-8-sig") as f:
    for r in csv.DictReader(f, delimiter="|"):
        if r["GEOID_ZCTA5_20"] and int(r["AREALAND_PART"]):
            cty.setdefault(r["GEOID_ZCTA5_20"], []).append((int(r["AREALAND_PART"]), r["GEOID_COUNTY_20"]))
write("us_zip_counties.tsv.gz", [f"{z}\t{' '.join(c for _, c in sorted(v, reverse=True))}" for z, v in sorted(cty.items())])
places = {}
for name, keep in (("2024_Gaz_place_national.txt", None), ("2024_Gaz_cousubs_national.txt", TOWN_STATES)):
    batch = {}
    for r in rows(name):
        if keep and r["USPS"] not in keep:
            continue
        n = r["NAME"].split(" (balance)")[0]
        for x in LSAD:
            if n.endswith(x):
                n = n[: -len(x)]
                break
        area = float(r["ALAND"] or 0)
        # "Nashville-Davidson", "Louisville/Jefferson County", "Lexington-Fayette": the first name is the city people write
        for alias in {n, *(n.split(s)[0] for s in ("/", "-") if s in n and area > 3e8)}:
            k = (r["USPS"], geo.city_key(alias))
            if k[1] and k not in places and (k not in batch or area > batch[k][0]):
                batch[k] = (area, pt(r))
    places.update({k: v for k, v in batch.items()})
write("us_places.tsv.gz", sorted(f"{s}\t{c}\t{p}" for (s, c), (_, p) in places.items()))
