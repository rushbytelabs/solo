#!/usr/bin/env python3
"""Build the full 7-size Inno Setup small-wizard image set from the SOLO logo.

Inno Setup 6.6+ picks the best match from up to seven square images for DPI
100%-250%: 58, 77, 97, 116, 124, 143, 159 px. Each image is the same SOLO
logo used everywhere else (assets/logo.svg: dark tile, violet pill, cyan dot),
composited on the installer's base colour so it renders as a 24-bit BMP.

Writes build/wizard-small-<size>.bmp for each size.
Usage: python scripts/complete-wizard-small.py [--project <repo>]
"""
import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILLS = Path.home() / ".config" / "opencode" / "skills"
sys.path.insert(0, str(SKILLS / "installer-branding-assets" / "scripts"))
sys.dont_write_bytecode = True

import make_branding_assets as mba  # noqa: E402

SIZES = [58, 77, 97, 116, 124, 143, 159]
# Inno's wizard pages are white; the logo tile sits on a matching base with a
# small margin so its rounded corners read cleanly in the top-right corner.
PAGE = "#f6f6f9"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--project", default=str(ROOT))
    args = ap.parse_args()
    project = Path(args.project).resolve()
    build = project / "build"
    logo = mba.load_logo(project / "assets" / "logo.svg")
    bg_rgb = mba.hex_to_rgb(PAGE)
    for stale in build.glob("wizard-small-*.bmp"):
        stale.unlink()
    for size in SIZES:
        canvas = mba.Image.new("RGBA", (size, size), bg_rgb + (255,))
        inner = max(1, round(size * 0.84))
        mark = logo.copy()
        mark.thumbnail((inner, inner), mba.Image.LANCZOS)
        canvas.alpha_composite(mark, ((size - mark.width) // 2, (size - mark.height) // 2))
        out = build / f"wizard-small-{size}.bmp"
        canvas.convert("RGB").save(out, "BMP")
        info = mba.verify(out)
        print(f"wrote build/{out.name} {size}x{size} {info.get('bpp', 24)}-bit")
    return 0


if __name__ == "__main__":
    sys.exit(main())
