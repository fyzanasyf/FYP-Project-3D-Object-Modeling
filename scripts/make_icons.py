# Generates PWA icons (run: npm run icons). Requires Pillow.
from PIL import Image, ImageDraw
import math, os

STOPS = [(0, (43, 27, 90)), (0.45, (180, 35, 122)), (0.8, (240, 122, 43)), (1, (249, 214, 92))]
def ramp(t):
    for (a, ca), (b, cb) in zip(STOPS, STOPS[1:]):
        if t <= b:
            f = (t - a) / (b - a)
            return tuple(int(ca[i] + (cb[i] - ca[i]) * f) for i in range(3))
    return STOPS[-1][1]

def icon(size, maskable=False):
    S = size * 4
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if maskable:
        d.rectangle([0, 0, S, S], fill=(29, 33, 40))
        pad = S * 0.2
    else:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.28), fill=(29, 33, 40))
        pad = 0
    u = (S - 2 * pad) / 32
    pts = [(7, 11), (16, 25), (25, 11)]
    w = 3.4 * u
    # draw the V as many small circles coloured along a diagonal gradient
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        steps = int(S)
        for i in range(steps + 1):
            t = i / steps
            x = pad + (x0 + (x1 - x0) * t) * u
            y = pad + (y0 + (y1 - y0) * t) * u
            g = ((x - pad) / (S - 2 * pad) + 1 - (y - pad) / (S - 2 * pad)) / 2
            c = ramp(max(0, min(1, g)))
            d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=c)
    r = 2.2 * u
    cx, cy = pad + 16 * u, pad + 8 * u
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(249, 214, 92))
    return img.resize((size, size), Image.LANCZOS)

out = os.path.join(os.path.dirname(__file__), '..', 'public')
icon(192).save(os.path.join(out, 'icons', 'icon-192.png'))
icon(512).save(os.path.join(out, 'icons', 'icon-512.png'))
icon(512, maskable=True).save(os.path.join(out, 'icons', 'icon-maskable-512.png'))
# Apple touch icon: full-bleed square (iOS rounds the corners itself)
icon(180, maskable=True).convert('RGB').save(os.path.join(out, 'apple-touch-icon.png'))
print('icons written')
