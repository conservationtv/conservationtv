"""Static weights of the apps' variable Figtree, which the fframes renderer matches by family and weight.

    uv run --with fonttools --with brotli python scripts/fonts.py <figtree-latin-wght-normal.woff2> <out dir>
"""

import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

NAMES = {400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold"}

source, out = Path(sys.argv[1]), Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
for weight, style in NAMES.items():
    font = instantiateVariableFont(TTFont(source), {"wght": weight})
    font.flavor = None
    font["OS/2"].usWeightClass = weight
    for name_id, text in {1: "Figtree", 2: style, 4: f"Figtree {style}", 6: f"Figtree-{style}", 16: "Figtree", 17: style}.items():
        font["name"].setName(text, name_id, 3, 1, 0x409)
        font["name"].setName(text, name_id, 1, 0, 0)
    font.save(out / f"Figtree-{style}.ttf")
    print(style, len(font.getBestCmap()), "glyphs", (out / f"Figtree-{style}.ttf").stat().st_size)
