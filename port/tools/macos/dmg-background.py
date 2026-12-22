# /// script
# dependencies = ["numpy==2.3.5", "pillow==12.0.0", "scipy==1.16.3"]
# ///
"""Draw port/assets/dmg.png and dmg@2x.png from the app icon's coast. Run on macOS: uv run port/tools/macos/dmg-background.py"""

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import gaussian_filter

W, H = 1634, 1044
# Centers from dmg.py icon_locations, in 2x pixels.
APP, FOLDER = (414, 544), (1220, 544)
SCALE = 1.08
# The middle of the bay in the mirrored coast.
BAY = (524, 635)
INK = (6, 52, 64)

coast = Image.open("port/macos/AppIcon.icon/Assets/coast-light.png").convert("RGB")
size = round(coast.width * SCALE)
coast = np.asarray(coast.resize((size, size), Image.LANCZOS), np.float32)[:, ::-1]
left = FOLDER[0] - round(BAY[0] * SCALE)
top = FOLDER[1] + 24 - round(BAY[1] * SCALE)

# Open sea: the coast's own ripples, scattered in overlapping patches over a smooth tone.
patch = 230
ripples = coast - gaussian_filter(coast, (30, 30, 0))
# Water only: right of the bay's mouth in the original, left of it here.
source = ripples[round(430 * SCALE):round(735 * SCALE), 0:round(440 * SCALE)]
rng = np.random.default_rng(7)
window = np.hanning(patch)[:, None] * np.hanning(patch)[None, :]
sea = np.zeros((H + 2 * patch, W + 2 * patch, 3), np.float32)
power = np.zeros(sea.shape[:2], np.float32)
for y in range(0, H + patch, patch // 3):
    for x in range(0, W + patch, patch // 3):
        sy = rng.integers(0, source.shape[0] - patch)
        sx = rng.integers(0, source.shape[1] - patch)
        sea[y:y + patch, x:x + patch] += source[sy:sy + patch, sx:sx + patch] * window[..., None]
        power[y:y + patch, x:x + patch] += window ** 2
sea = (sea / np.sqrt(np.maximum(power, 1e-4))[..., None])[patch:-patch, patch:-patch]

rows = slice(-top, -top + H)
edge = gaussian_filter(coast[rows, :40].mean(axis=1), (60, 0))
light = np.array([190, 224, 230], np.float32)
fade = np.clip(np.arange(W) / (left + 60), 0, 1)[None, :, None]
sea += light * (1 - fade) + edge[:, None] * fade

image = sea.copy()
blend = np.clip((np.arange(W - left) - 4) / 100, 0, 1)
blend = (blend * blend * (3 - 2 * blend))[None, :, None]
image[:, left:] = sea[:, left:] * (1 - blend) + coast[rows, :W - left] * blend

# Lift the water behind the two Finder labels, which are always black.
yy, xx = np.mgrid[0:H, 0:W]
for cx, cy in (APP, FOLDER):
    glow = 0.30 * np.exp(-(((xx - cx) / 170) ** 2 + ((yy - cy - 60) / 150) ** 2))[..., None]
    image = image * (1 - glow) + np.array([225, 246, 246]) * glow

canvas = Image.fromarray(np.clip(image, 0, 255).astype(np.uint8))


def text(center, baseline, value, points, weight, fill):
    font = ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", points * 2)
    axes = [axis["default"] for axis in font.get_variation_axes()]
    for index, axis in enumerate(font.get_variation_axes()):
        name = axis["name"].decode() if isinstance(axis["name"], bytes) else axis["name"]
        if name == "Weight":
            axes[index] = weight
        elif name == "Optical Size":
            axes[index] = min(max(points, axis["minimum"]), axis["maximum"])
    font.set_variation_by_axes(axes)
    ImageDraw.Draw(canvas).text((center, baseline), value, font=font, fill=fill, anchor="ms")


text(APP[0], 196, "IsleCode", 40, 700, INK)
text(APP[0], 254, "Drag into Applications to install", 15, 500, INK)

# The route into the bay, drawn at 4x for smooth edges.
k = 4
route = Image.new("L", (W * k, H * k))
draw = ImageDraw.Draw(route)
start, end, bow = 600, 1010, 46


def point(t):
    x = start + (end - start) * t
    return x, APP[1] - 4 * bow * t * (1 - t)


def dot(x, y, r):
    draw.ellipse([(x - r) * k, (y - r) * k, (x + r) * k, (y + r) * k], fill=255)


dashes = 9
for dash in range(dashes):
    for step in range(41):
        dot(*point((dash + 0.55 * step / 40) / dashes if dash < dashes - 1 else (dash + step / 40) / dashes), 5)
tip = np.array(point(1))
back = np.array(point(0.97)) - tip
back /= np.linalg.norm(back)
for angle in (-0.72, 0.72):
    c, s = np.cos(angle), np.sin(angle)
    arm = np.array([back[0] * c - back[1] * s, back[0] * s + back[1] * c]) * 40
    for step in range(81):
        dot(*(tip + arm * step / 80), 5)
route = route.resize((W, H), Image.LANCZOS)
shade = Image.fromarray((gaussian_filter(np.asarray(route, np.float32), 7) * 0.55).astype(np.uint8))
canvas.paste(INK, (0, 3), shade)
canvas.paste((255, 255, 255), (0, 0), route)

canvas.save("port/assets/dmg@2x.png", optimize=True)
canvas.resize((W // 2, H // 2), Image.LANCZOS).save("port/assets/dmg.png", optimize=True)
