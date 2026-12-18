#!/usr/bin/env python3
"""Draw the extension icons (run with a Python that has Pillow)."""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

SIZE = 1024
OUT = Path("extension/icons")
OUT.mkdir(parents=True, exist_ok=True)


def rounded_mask(radius: int) -> Image.Image:
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=radius, fill=255)
    return mask


def gradient() -> Image.Image:
    y, x = np.mgrid[0:SIZE, 0:SIZE]
    t = ((x + y) / (SIZE * 2)).astype(np.float32)
    top = np.array([37, 99, 235], np.float32)
    bottom = np.array([6, 182, 212], np.float32)
    rgb = top + (bottom - top) * t[..., None]
    # A soft diagonal highlight in the upper-left corner.
    glow = np.exp(-(((x - 250) ** 2 + (y - 180) ** 2) / (2 * 250**2)))
    rgb = rgb + glow[..., None] * np.array([35, 45, 55], np.float32)
    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    return Image.fromarray(rgb, "RGB")


def draw_icon() -> Image.Image:
    image = gradient().convert("RGBA")
    image.putalpha(rounded_mask(228))

    glyph = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(glyph)

    # Soft shadow under the play glyph.
    shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    ds = ImageDraw.Draw(shadow)
    ds.polygon([(318, 268), (318, 776), (724, 522)], fill=(0, 0, 0, 90))
    ds.line([(806, 470), (806, 272)], fill=(0, 0, 0, 90), width=48)
    ds.line([(722, 356), (806, 272), (890, 356)], fill=(0, 0, 0, 90), width=48, joint="curve")
    shadow = shadow.filter(ImageFilter.GaussianBlur(22))
    image.alpha_composite(shadow)

    # Play triangle.
    d.polygon([(300, 250), (300, 794), (706, 522)], fill=(255, 255, 255, 255))

    # Up arrow: "upscale".
    white = (255, 255, 255, 255)
    d.line([(806, 462), (806, 280)], fill=white, width=44)
    d.line([(724, 360), (806, 278), (888, 360)], fill=white, width=44, joint="curve")

    # Small sparkle in the lower-right.
    cx, cy, r = 820, 700, 34
    d.polygon(
        [(cx, cy - r), (cx + r * 0.3, cy - r * 0.3), (cx + r, cy), (cx + r * 0.3, cy + r * 0.3),
         (cx, cy + r), (cx - r * 0.3, cy + r * 0.3), (cx - r, cy), (cx - r * 0.3, cy - r * 0.3)],
        fill=(255, 255, 255, 235),
    )

    image.alpha_composite(glyph)
    return image


icon = draw_icon()
for size in (16, 32, 48, 128):
    icon.resize((size, size), Image.Resampling.LANCZOS).save(OUT / f"icon{size}.png", optimize=True)

print(f"Wrote icons to {OUT}")
