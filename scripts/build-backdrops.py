"""Stitch CARTO basemap tiles into a static backdrop per dataset.

Reads docs/public/data/<name>.json for the lng/lat bbox (written by
build-datasets.py with geo=True) and writes
docs/public/data/<name>-bg-{light,dark}.png cropped to exactly that bbox,
so the image letterboxes onto the normalized point space 1:1 (the residual
mercator-vs-equirectangular shear over these small spans is sub-pixel).

Run: scripts/.venv/bin/python scripts/build-backdrops.py [name ...]
"""

import json
import math
import subprocess
import sys
from pathlib import Path

from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "docs" / "public" / "data"
TILE = "https://basemaps.cartocdn.com/{style}_all/{z}/{x}/{y}.png"

# display box is ~720x384 CSS px letterboxed by aspect; 2x DPR + headroom
TARGET_W = 1400


def merc_x(lng):
    return (lng + 180.0) / 360.0


def merc_y(lat):
    s = math.sin(math.radians(lat))
    return 0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)


def fetch(url):
    # urllib gets its connection dropped by the tile CDN; curl works
    return subprocess.run(["curl", "-sf", url], capture_output=True, check=True).stdout


def build(name, style):
    meta = json.loads((OUT / f"{name}.json").read_text())
    min_lng, min_lat, max_lng, max_lat = meta["bbox"]

    # smallest zoom whose bbox crop is at least TARGET_W px wide
    for z in range(8, 17):
        w_px = (merc_x(max_lng) - merc_x(min_lng)) * 256 * 2**z
        if w_px >= TARGET_W:
            break

    n = 2**z
    x0f, x1f = merc_x(min_lng) * n, merc_x(max_lng) * n
    y0f, y1f = merc_y(max_lat) * n, merc_y(min_lat) * n  # y grows southward
    tx0, tx1 = math.floor(x0f), math.floor(x1f)
    ty0, ty1 = math.floor(y0f), math.floor(y1f)

    mosaic = Image.new("RGB", ((tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256))
    import io

    for tx in range(tx0, tx1 + 1):
        for ty in range(ty0, ty1 + 1):
            png = fetch(TILE.format(style=style, z=z, x=tx, y=ty))
            tile = Image.open(io.BytesIO(png)).convert("RGB")
            mosaic.paste(tile, ((tx - tx0) * 256, (ty - ty0) * 256))

    # crop to the exact bbox
    left = round((x0f - tx0) * 256)
    upper = round((y0f - ty0) * 256)
    crop = mosaic.crop((left, upper, round((x1f - tx0) * 256), round((y1f - ty0) * 256)))

    out = OUT / f"{name}-bg-{style}.webp"
    crop.save(out, quality=82, method=6)
    print(f"{name} {style}: z{z} {tx1 - tx0 + 1}x{ty1 - ty0 + 1} tiles -> {crop.size[0]}x{crop.size[1]} px, {out.stat().st_size // 1024} KB")


names = sys.argv[1:] or ["nyc-taxi", "gowalla-sf", "nyc-poi"]
for name in names:
    for style in ("light", "dark"):
        build(name, style)
