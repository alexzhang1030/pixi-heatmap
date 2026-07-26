"""Build the Earth-at-night demo assets from the NASA Black Marble image.

Source: the equirectangular night-lights JPEG mirrored in the three-globe
examples (NASA Earth Observatory / NOAA NGDC imagery, public domain).

Outputs into docs/public/data/:
- earth-bg.webp      dimmed color backdrop (2048x1024)
- earth-density.png  1024x512 grayscale sampling density (lights luminance,
                     background-subtracted, gamma-compressed)

Run: scripts/.venv/bin/python scripts/build-earth.py
"""

import io
import subprocess
from pathlib import Path

from PIL import Image

URL = "https://unpkg.com/three-globe@2.44.0/example/img/earth-night.jpg"
OUT = Path(__file__).resolve().parent.parent / "docs" / "public" / "data"

raw = subprocess.run(["curl", "-sfL", URL], capture_output=True, check=True).stdout
img = Image.open(io.BytesIO(raw)).convert("RGB")
print(f"source: {img.size[0]}x{img.size[1]}")

# --- backdrop: dim so the heat layer pops over it -----------------------------
bg = img.resize((2048, 1024), Image.LANCZOS)
bg = bg.point(lambda v: int(v * 0.55))
bg.save(OUT / "earth-bg.webp", quality=78, method=6)

# --- sampling density ----------------------------------------------------------
# City lights are warm white (R≈G≈B high); ice/sand/ocean glow is blue-dominated
# (R≤20). The R channel alone separates them — no chroma math needed.
red = img.getchannel("R").resize((1024, 512), Image.LANCZOS)


def to_density(v):
    base = max(0, v - 20)
    # gamma < 1 compresses the huge city/rural dynamic range so rural areas
    # still get sampled, then renormalize to 0..255
    return min(255, int((base / 235) ** 0.45 * 255))


density = red.point(to_density)
density.save(OUT / "earth-density.png", optimize=True)

for f in ("earth-bg.webp", "earth-density.png"):
    p = OUT / f
    print(f"{f}: {p.stat().st_size // 1024} KB")
