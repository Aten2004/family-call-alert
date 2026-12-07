import math
import os
import struct
import zlib


def clamp01(v):
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def smoothstep(edge0, edge1, x):
    t = clamp01((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def sdf_rounded_rect(px, py, cx, cy, hw, hh, r):
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    ox = max(dx, 0.0)
    oy = max(dy, 0.0)
    return math.hypot(ox, oy) + min(max(dx, dy), 0.0) - r


def sdf_circle(px, py, cx, cy, r):
    return math.hypot(px - cx, py - cy) - r


def sdf_segment(px, py, ax, ay, bx, by, r):
    pax = px - ax
    pay = py - ay
    bax = bx - ax
    bay = by - ay
    denom = bax * bax + bay * bay
    h = clamp01((pax * bax + pay * bay) / denom) if denom > 0 else 0.0
    return math.hypot(pax - bax * h, pay - bay * h) - r


def blend(dst, src_rgb, alpha):
    a = clamp01(alpha)
    inv = 1.0 - a
    return (
        dst[0] * inv + src_rgb[0] * a,
        dst[1] * inv + src_rgb[1] * a,
        dst[2] * inv + src_rgb[2] * a,
    )


def render_icon(size):
    rows = bytearray()
    aa = 1.5 / size

    for y in range(size):
        rows.append(0)  # PNG filter type 0
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size

            # Rounded tile mask
            tile_d = sdf_rounded_rect(nx, ny, 0.5, 0.5, 0.5, 0.5, 0.21)
            tile_alpha = smoothstep(aa, -aa, tile_d)
            if tile_alpha <= 0.001:
                rows.extend((0, 0, 0, 0))
                continue

            # Soft dark slate background gradient (#252936 -> #181B23)
            g = clamp01(0.5 * nx + 0.5 * ny)
            col = (
                37.0 * (1.0 - g) + 24.0 * g,
                41.0 * (1.0 - g) + 27.0 * g,
                54.0 * (1.0 - g) + 35.0 * g,
            )

            # Warm ambient glow behind bell
            glow_dist = math.hypot(nx - 0.5, ny - 0.52)
            glow = max(0.0, 1.0 - glow_dist / 0.36) ** 2 * 0.22
            col = blend(col, (229.0, 169.0, 76.0), glow)

            # Sound arcs on left and right
            for side in (-1.0, 1.0):
                dx = (nx - 0.5) * side
                dy = ny - 0.50
                ang = math.atan2(-dy, dx)
                rad = math.hypot(dx, dy)
                if 0.35 < ang < 1.05:
                    arc_d = abs(rad - 0.295) - 0.013
                    arc_a = smoothstep(aa, -aa, arc_d) * 0.72
                    col = blend(col, (244.0, 196.0, 109.0), arc_a)

            # Plunger stem
            stem_d = sdf_rounded_rect(nx, ny, 0.5, 0.30, 0.024, 0.036, 0.012)
            col = blend(col, (213.0, 154.0, 62.0), smoothstep(aa, -aa, stem_d))

            # Plunger knob
            knob_d = sdf_rounded_rect(nx, ny, 0.5, 0.255, 0.070, 0.022, 0.021)
            col = blend(col, (245.0, 200.0, 114.0), smoothstep(aa, -aa, knob_d))

            # Service bell dome (semi-ellipse clipped at ny <= 0.62)
            ex = (nx - 0.5) / 0.26
            ey = (ny - 0.62) / 0.295
            ellipse_d = (math.hypot(ex, ey) - 1.0) * 0.26
            clip_d = max(ellipse_d, ny - 0.62)
            dome_a = smoothstep(aa, -aa, clip_d)
            if dome_a > 0.001:
                t = clamp01((ny - 0.325) / 0.295)
                # Warm brass vertical gradient
                brass = (
                    246.0 * (1.0 - t) + 195.0 * t,
                    203.0 * (1.0 - t) + 131.0 * t,
                    122.0 * (1.0 - t) + 42.0 * t,
                )
                # Specular highlight curve on upper-left of dome
                hl_d = sdf_segment(nx, ny, 0.35, 0.54, 0.44, 0.39, 0.014)
                brass = blend(brass, (255.0, 244.0, 214.0), smoothstep(aa, -aa, hl_d) * 0.55)
                col = blend(col, brass, dome_a)

            # Bell lower rim
            rim_d = sdf_rounded_rect(nx, ny, 0.5, 0.642, 0.29, 0.025, 0.024)
            col = blend(col, (201.0, 138.0, 46.0), smoothstep(aa, -aa, rim_d))

            # Slate base plate
            base_d = sdf_rounded_rect(nx, ny, 0.5, 0.703, 0.32, 0.032, 0.030)
            base_a = smoothstep(aa, -aa, base_d)
            if base_a > 0.001:
                base_col = (52.0, 58.0, 76.0) if ny < 0.688 else (42.0, 47.0, 62.0)
                col = blend(col, base_col, base_a)

            rows.extend((
                int(max(0, min(255, round(col[0])))),
                int(max(0, min(255, round(col[1])))),
                int(max(0, min(255, round(col[2])))),
                int(max(0, min(255, round(tile_alpha * 255.0)))),
            ))

    return bytes(rows)


def png_chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path, size):
    raw = render_icon(size)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(raw, 9)
    png = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    out_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "icons")
    for sz in (180, 192, 512):
        target = os.path.join(out_dir, f"icon-{sz}.png")
        write_png(target, sz)
        print(f"Generated {target} ({sz}x{sz})")
