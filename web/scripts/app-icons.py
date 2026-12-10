"""Draws the app's PNG icons from the same shapes as public/icon.svg.

Home screens and notifications need bitmaps: iOS takes only a PNG
apple-touch-icon, Android shows a PNG notification icon, and its status bar
a white-on-transparent badge. Run: python3 web/scripts/app-icons.py
(standard library only; writes the same bytes every time).
"""
import os
import struct
import zlib

ORANGE = (0xFF, 0x5A, 0x1F)
NAVY = (0x07, 0x1C, 0x2F)
OUT = os.path.join(os.path.dirname(__file__), "..", "public")
SS = 4  # samples per pixel along each side


def inside_rounded(x, y, r):
    """(x, y) in the 64x64 rounded square of corner radius r."""
    cx = min(max(x, r), 64 - r)
    cy = min(max(y, r), 64 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def on_ring(x, y):
    d = ((x - 32) ** 2 + (y - 32) ** 2) ** 0.5
    return 11 <= d <= 19  # r=15, stroke 8


def draw(size, badge=False, corner=14):
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            bg = ring = 0
            for sy in range(SS):
                for sx in range(SS):
                    x = (px + (sx + 0.5) / SS) * 64 / size
                    y = (py + (sy + 0.5) / SS) * 64 / size
                    if on_ring(x, y):
                        ring += 1
                    elif not badge and inside_rounded(x, y, corner):
                        bg += 1
            n = SS * SS
            if badge:
                row += bytes((255, 255, 255, round(255 * ring / n)))
                continue
            a = (bg + ring) / n
            if a == 0:
                row += bytes(4)
                continue
            col = [(ORANGE[i] * bg + NAVY[i] * ring) / (bg + ring) for i in range(3)]
            row += bytes([round(c) for c in col] + [round(255 * a)])
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


# iOS rounds the corners of a home-screen icon itself (and fills transparent
# ones with black), so its icon is the full square.
for name, size, badge, corner in [("icon-192.png", 192, False, 14), ("icon-512.png", 512, False, 14),
                                  ("apple-touch-icon.png", 180, False, 0), ("badge.png", 96, True, 0)]:
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(draw(size, badge, corner))
