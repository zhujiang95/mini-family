# -*- coding: utf-8 -*-
"""Generate the "Expiry Manager" module logo (alarm clock + price tag).

Composition: red rounded base (consistent with host logo A), a big cream
alarm-clock face with red hands and a sun-yellow pin, bell ears on top,
a sun-yellow tag at the top-right corner and an orange "expiring" dot at
the bottom-right.
Draws at 4x supersample then downsamples for anti-aliasing.
Outputs: assets/logo/expiry-mgr-512.png (512) and assets/icons/expiry-mgr.png (96).
"""
import os
from PIL import Image, ImageDraw

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(BASE))  # mini-family project root
SS = 4                    # supersample factor
CANVAS = 512 * SS

# palette (same family as host logo A)
ZHU = (196, 85, 47)       # #C4552F zhu red (base / clock hands)
SUN = (255, 197, 61)      # #FFC53D warm yellow (tag / clock pin)
CREAM = (255, 244, 224)   # #FFF4E0 cream (clock face / bells / feet)
ORANGE = (240, 138, 60)   # #F08A3C expiring dot


def circle(d, cx, cy, r, fill):
    d.ellipse([(cx - r) * SS, (cy - r) * SS, (cx + r) * SS, (cy + r) * SS], fill=fill)


def round_line(d, p1, p2, width, fill):
    """Line with round caps at 1x coordinate scale."""
    d.line([p1[0] * SS, p1[1] * SS, p2[0] * SS, p2[1] * SS], fill=fill, width=width * SS)
    r = width / 2.0
    circle(d, p1[0], p1[1], r, fill)
    circle(d, p2[0], p2[1], r, fill)


def draw_logo():
    img = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # rounded square base
    d.rounded_rectangle([16 * SS, 16 * SS, 496 * SS, 496 * SS], radius=112 * SS, fill=ZHU)
    # alarm-clock bells (two ears on top)
    circle(d, 156, 116, 52, CREAM)
    circle(d, 356, 116, 52, CREAM)
    # clock face
    circle(d, 256, 268, 158, CREAM)
    # feet
    round_line(d, (168, 400), (140, 434), 20, CREAM)
    round_line(d, (344, 400), (372, 434), 20, CREAM)
    # hour marks (12 / 3 / 9 short ticks)
    round_line(d, (256, 142), (256, 170), 14, ZHU)
    round_line(d, (380, 268), (352, 268), 14, ZHU)
    round_line(d, (132, 268), (160, 268), 14, ZHU)
    # hands: hour to 10 o'clock, minute to 2 o'clock
    round_line(d, (256, 268), (196, 216), 22, ZHU)
    round_line(d, (256, 268), (322, 200), 16, ZHU)
    # center pin
    circle(d, 256, 268, 24, SUN)
    # top-right tag: small rotated-ish rounded square with a hole
    d.rounded_rectangle([352 * SS, 62 * SS, 470 * SS, 180 * SS], radius=30 * SS, fill=SUN)
    circle(d, 444, 88, 14, ZHU)
    # bottom-right orange "expiring" dot
    circle(d, 424, 424, 34, ORANGE)
    return img


def main():
    big = draw_logo()
    img512 = big.resize((512, 512), Image.LANCZOS)
    img512.convert("RGB").save(os.path.join(BASE, "expiry-mgr-512.png"), quality=92)
    print("saved expiry-mgr-512.png (512x512)")
    icons = os.path.join(ROOT, "assets", "icons")
    os.makedirs(icons, exist_ok=True)
    img512.resize((96, 96), Image.LANCZOS).convert("RGBA").save(
        os.path.join(icons, "expiry-mgr.png"))
    print("saved assets/icons/expiry-mgr.png (96x96)")


if __name__ == "__main__":
    main()
