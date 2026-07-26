#!/usr/bin/env python3
"""Builds the docs' real-world datasets from raw downloads in /tmp/hm-data.

Outputs docs/public/data/<name>.bin (Float32 x,y pairs, aspect-preserving
normalized coords) + <name>.json meta (label, attribution, totals, aspect).

Run with: scripts/.venv/bin/python scripts/build-datasets.py
Re-downloads are needed only when refreshing the source data.
"""

import gzip
import json
import math
import random
import struct
from pathlib import Path

import geopandas as gpd
import pyarrow.parquet as pq

RAW = Path("/tmp/hm-data")
OUT = Path(__file__).resolve().parent.parent / "docs" / "public" / "data"
OUT.mkdir(parents=True, exist_ok=True)

random.seed(20260725)


def write_dataset(name, label, source, points, value_of=None, geo=False):
    """points: [(lng, lat)] — project with cos(lat0) correction, keep aspect.

    geo=True also writes <name>-geo.bin (f32 lng/lat pairs in the same point
    order) and a lng/lat bbox in the meta, for the map viewport demo.
    """
    lat0 = math.radians(sum(p[1] for p in points) / len(points))
    kx = math.cos(lat0)
    xs = [p[0] * kx for p in points]
    ys = [p[1] for p in points]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    span = max(max_x - min_x, max_y - min_y)

    buf = bytearray()
    geo_buf = bytearray() if geo else None
    for i, (lng, lat) in enumerate(points):
        nx = (xs[i] - min_x) / span
        # flip y so north is up
        ny = 1.0 - (ys[i] - min_y) / span
        v = value_of(i) if value_of else 1.0
        buf += struct.pack("<fff", nx, ny, v)
        if geo:
            geo_buf += struct.pack("<ff", lng, lat)

    (OUT / f"{name}.bin").write_bytes(bytes(buf))
    if geo:
        (OUT / f"{name}-geo.bin").write_bytes(bytes(geo_buf))
    aspect = (max_x - min_x) / span, (max_y - min_y) / span
    meta = {
        "label": label,
        "source": source,
        "total": len(points),
        "aspect": [round(a, 6) for a in aspect],
    }
    if geo:
        meta["bbox"] = [
            round(min(p[0] for p in points), 6),
            round(min(p[1] for p in points), 6),
            round(max(p[0] for p in points), 6),
            round(max(p[1] for p in points), 6),
        ]
    (OUT / f"{name}.json").write_text(json.dumps(meta, indent=2))
    print(f"{name}: {len(points)} points -> {(OUT / (name + '.bin')).stat().st_size / 1e6:.1f} MB, aspect {meta['aspect']}")


def taxi():
    """2025-06 yellow cab pickups: trips are zone IDs since 2016, so each
    sampled trip lands at a uniform random point inside its pickup zone."""
    zones = gpd.read_file("/tmp/hm-data/taxi_zones/taxi_zones/taxi_zones.shp").to_crs(4326)
    polys = {int(r.LocationID): r.geometry for r in zones.itertuples()}

    table = pq.read_table(RAW / "taxi.parquet", columns=["PULocationID"])
    counts = table.group_by("PULocationID").aggregate([("PULocationID", "count")])
    ids = counts.column("PULocationID").to_pylist()
    ns = counts.column("PULocationID_count").to_pylist()

    # exclude unknown/NA zones (264, 265) and anything without geometry
    weights = [(i, n) for i, n in zip(ids, ns) if i in polys]
    total = sum(n for _, n in weights)

    target = 150_000
    points = []
    for loc_id, n in weights:
        take = round(target * n / total)
        if take == 0:
            continue
        poly = polys[loc_id]
        minx, miny, maxx, maxy = poly.bounds
        got = 0
        # rejection sampling inside the zone polygon
        while got < take:
            batch = take * 2
            for _ in range(batch):
                if got >= take:
                    break
                x = random.uniform(minx, maxx)
                y = random.uniform(miny, maxy)
                if poly.contains(__import__("shapely").Point(x, y)):
                    points.append((x, y))
                    got += 1
    random.shuffle(points)
    write_dataset(
        "nyc-taxi",
        "NYC taxi pickups",
        "NYC TLC Yellow Taxi Trip Records (June 2025), pickup zones sampled uniformly",
        points,
        geo=True,
    )


def gowalla():
    """Gowalla check-ins in the SF Bay Area, reservoir-sampled."""
    bbox = (-122.55, 37.15, -121.55, 37.95)
    target = 150_000
    reservoir = []
    seen = 0
    with gzip.open(RAW / "gowalla.txt.gz", "rt") as f:
        for line in f:
            parts = line.split("\t")
            if len(parts) < 5:
                continue
            lat, lng = float(parts[2]), float(parts[3])
            if not (bbox[0] <= lng <= bbox[2] and bbox[1] <= lat <= bbox[3]):
                continue
            seen += 1
            if len(reservoir) < target:
                reservoir.append((lng, lat))
            else:
                j = random.randint(0, seen - 1)
                if j < target:
                    reservoir[j] = (lng, lat)
    print(f"gowalla: {seen} check-ins in bbox, sampled {len(reservoir)}")
    random.shuffle(reservoir)
    write_dataset(
        "gowalla-sf",
        "Gowalla check-ins (SF Bay Area)",
        "Stanford SNAP Gowalla dataset, June 2009 – Oct 2010",
        reservoir,
        geo=True,
    )


def poi():
    data = json.loads((RAW / "osm-poi.json").read_text())
    points = [(e["lon"], e["lat"]) for e in data["elements"] if "lon" in e and "lat" in e]
    write_dataset(
        "nyc-poi",
        "Restaurants & cafes (Manhattan)",
        "OpenStreetMap POI via Overpass API",
        points,
        geo=True,
    )


import sys

only = set(sys.argv[1:])
if not only or "taxi" in only:
    taxi()
if not only or "gowalla" in only:
    gowalla()
if not only or "poi" in only:
    poi()
