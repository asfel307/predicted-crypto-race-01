#!/usr/bin/env python3
"""Generate the Steady Basis Momentum avatar: a 512x512 PNG.

Standard library only. The PNG is encoded by hand (zlib + struct) so the
tool runs anywhere Python 3 does, with no Pillow requirement. The drawing
is a dark navy field, a faint grid, rising momentum bars, and a thick
teal-to-orange momentum line ending in a bright node: steady basis, gentle
climb, matching the bot's low-variance design.

Usage:
    python3 tools/make-avatar.py [output.png]

Default output is predicted-crypto-race-01-avatar.png next to the repo
directory (one level above the repo root), so the avatar itself is not
committed into the repo.
"""

import math
import os
import struct
import sys
import zlib

SIZE = 512

# Palette: deep navy background, teal momentum, orange accent.
BG_TOP = (10, 18, 38)
BG_BOTTOM = (16, 32, 64)
GRID = (38, 58, 102)
TEAL = (45, 212, 191)
ORANGE = (251, 146, 60)
WHITE = (240, 248, 255)
BAR = (30, 64, 110)


class Canvas:
    """Tiny RGB pixel buffer with alpha-blended drawing helpers."""

    def __init__(self, width, height):
        self.width = width
        self.height = height
        self.pixels = bytearray(width * height * 3)

    def blend(self, x, y, color, alpha=1.0):
        if x < 0 or y < 0 or x >= self.width or y >= self.height:
            return
        i = (y * self.width + x) * 3
        if alpha >= 1.0:
            self.pixels[i], self.pixels[i + 1], self.pixels[i + 2] = color
        else:
            for c in range(3):
                self.pixels[i + c] = int(
                    self.pixels[i + c] * (1.0 - alpha) + color[c] * alpha
                )

    def fill_vertical_gradient(self, top, bottom):
        for y in range(self.height):
            t = y / max(1, self.height - 1)
            color = tuple(int(top[c] + (bottom[c] - top[c]) * t) for c in range(3))
            row = bytes(color) * self.width
            start = y * self.width * 3
            self.pixels[start:start + len(row)] = row

    def fill_rect(self, x0, y0, x1, y1, color, alpha=1.0):
        for y in range(max(0, y0), min(self.height, y1)):
            for x in range(max(0, x0), min(self.width, x1)):
                self.blend(x, y, color, alpha)

    def fill_circle(self, cx, cy, radius, color, alpha=1.0):
        r2 = radius * radius
        for y in range(int(cy - radius - 1), int(cy + radius + 2)):
            for x in range(int(cx - radius - 1), int(cx + radius + 2)):
                if (x - cx) ** 2 + (y - cy) ** 2 <= r2:
                    self.blend(x, y, color, alpha)

    def ring(self, cx, cy, radius, thickness, color, alpha=1.0):
        outer = radius + thickness / 2.0
        inner = radius - thickness / 2.0
        for y in range(int(cy - outer - 1), int(cy + outer + 2)):
            for x in range(int(cx - outer - 1), int(cx + outer + 2)):
                dist = math.hypot(x - cx, y - cy)
                if inner <= dist <= outer:
                    self.blend(x, y, color, alpha)

    def thick_line(self, points, thickness, color_at, alpha=1.0):
        """Draw a polyline; color_at(t) maps 0..1 progress to an RGB tuple."""
        total_segments = len(points) - 1
        for seg in range(total_segments):
            x0, y0 = points[seg]
            x1, y1 = points[seg + 1]
            length = math.hypot(x1 - x0, y1 - y0)
            steps = max(2, int(length * 2))
            for step in range(steps + 1):
                t = step / steps
                x = x0 + (x1 - x0) * t
                y = y0 + (y1 - y0) * t
                progress = (seg + t) / total_segments
                self.fill_circle(x, y, thickness / 2.0, color_at(progress), alpha=alpha)


def lerp_color(a, b, t):
    return tuple(int(a[c] + (b[c] - a[c]) * t) for c in range(3))


def draw():
    canvas = Canvas(SIZE, SIZE)
    canvas.fill_vertical_gradient(BG_TOP, BG_BOTTOM)

    # Faint grid.
    for pos in range(64, SIZE, 64):
        canvas.fill_rect(pos, 0, pos + 2, SIZE, GRID, alpha=0.45)
        canvas.fill_rect(0, pos, SIZE, pos + 2, GRID, alpha=0.45)

    # Soft glow behind the end node.
    canvas.fill_circle(402, 128, 120, TEAL, alpha=0.10)
    canvas.fill_circle(402, 128, 72, ORANGE, alpha=0.10)

    # Rising bars along the bottom: the steady basis.
    bar_width = 44
    gap = 26
    base_y = 448
    heights = [70, 96, 88, 128, 158, 196]
    x = 52
    for i, height in enumerate(heights):
        color = lerp_color(BAR, TEAL, i / (len(heights) - 1) * 0.55)
        canvas.fill_rect(x, base_y - height, x + bar_width, base_y, color, alpha=0.85)
        canvas.fill_rect(x, base_y - height, x + bar_width, base_y - height + 6, TEAL, alpha=0.9)
        x += bar_width + gap

    # Baseline.
    canvas.fill_rect(40, base_y, SIZE - 40, base_y + 4, GRID, alpha=0.9)

    # Momentum line: gentle dips, steady climb, teal into orange.
    points = [
        (56, 392),
        (128, 348),
        (188, 366),
        (252, 292),
        (312, 306),
        (362, 214),
        (402, 128),
    ]
    # Soft under-glow pass, then the crisp line.
    canvas.thick_line(points, 34, lambda t: lerp_color(TEAL, ORANGE, t), alpha=0.16)
    canvas.thick_line(points, 15, lambda t: lerp_color(TEAL, ORANGE, t))

    # Nodes at each waypoint.
    for i, (px, py) in enumerate(points):
        t = i / (len(points) - 1)
        canvas.fill_circle(px, py, 13, lerp_color(TEAL, ORANGE, t))
        canvas.fill_circle(px, py, 6, WHITE)

    # End node: bright core with a ring, the locked-in split.
    canvas.ring(402, 128, 34, 7, ORANGE)
    canvas.fill_circle(402, 128, 17, ORANGE)
    canvas.fill_circle(402, 128, 8, WHITE)

    # Small orbit ring top-left for balance.
    canvas.ring(104, 112, 40, 6, TEAL, alpha=0.75)
    canvas.fill_circle(104, 112, 10, TEAL)
    canvas.fill_circle(140, 84, 7, ORANGE)

    return canvas


def write_png(canvas, path):
    """Encode an RGB canvas as a PNG using only zlib and struct."""
    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    raw = bytearray()
    stride = canvas.width * 3
    for y in range(canvas.height):
        raw.append(0)  # filter type: none
        start = y * stride
        raw.extend(canvas.pixels[start:start + stride])

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", canvas.width, canvas.height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as handle:
        handle.write(png)
    return len(png)


def default_output():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_dir = os.path.dirname(script_dir)
    parent_dir = os.path.dirname(repo_dir)
    return os.path.join(parent_dir, "predicted-crypto-race-01-avatar.png")


def main():
    output = sys.argv[1] if len(sys.argv) > 1 else default_output()
    canvas = draw()
    size = write_png(canvas, output)
    print(f"wrote {output} ({canvas.width}x{canvas.height}, {size} bytes)")


if __name__ == "__main__":
    main()
