#!/usr/bin/env python3
"""Render studio-grade cover artwork & transparent subtitle PNG strips for
Shengchang AI Drama Studio (M4B attached cover + MP4 waveform/subtitle video).

Usage:
  python3 scripts/render-video-assets.py <job.json>
"""
import json
import math
import os
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT_CANDIDATES = [
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
]


def hex_rgb(value, fallback=(20, 24, 36)):
    text = str(value or "").strip().lstrip("#")
    if len(text) == 6:
        try:
            return tuple(int(text[i : i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            pass
    return fallback


def load_font(size, bold=False):
    preferred = FONT_CANDIDATES[:]
    if bold:
        # Prefer STHeiti Medium / Hiragino index 1 (W6) when available
        preferred = [
            "/System/Library/Fonts/STHeiti Medium.ttc",
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/System/Library/Fonts/PingFang.ttc",
            *FONT_CANDIDATES,
        ]
    for path in preferred:
        if not os.path.exists(path):
            continue
        for idx in ([1, 0] if bold and path.endswith("Hiragino Sans GB.ttc") else [0]):
            try:
                return ImageFont.truetype(path, size, index=idx)
            except Exception:
                continue
    return ImageFont.load_default()


def fit_cover_image(image_path, size):
    img = Image.open(image_path).convert("RGB")
    tw, th = size
    sw, sh = img.size
    scale = max(tw / max(1, sw), th / max(1, sh))
    nw, nh = max(1, int(round(sw * scale))), max(1, int(round(sh * scale)))
    img = img.resize((nw, nh), Image.Resampling.LANCZOS)
    left = max(0, (nw - tw) // 2)
    top = max(0, (nh - th) // 2)
    return img.crop((left, top, left + tw, top + th))


def draw_vertical_gradient(width, height, top_rgb, bottom_rgb, glow_rgb=None, glow_center=(0.5, 0.28)):
    base = Image.new("RGB", (width, height), top_rgb)
    # Draw row-wise gradient cleanly via 1px column stretched to full width
    col = Image.new("RGB", (1, height))
    px = col.load()
    for y in range(height):
        t = y / max(1, height - 1)
        r = int(top_rgb[0] + (bottom_rgb[0] - top_rgb[0]) * t)
        g = int(top_rgb[1] + (bottom_rgb[1] - top_rgb[1]) * t)
        b = int(top_rgb[2] + (bottom_rgb[2] - top_rgb[2]) * t)
        px[0, y] = (r, g, b)
    base = col.resize((width, height), Image.Resampling.BILINEAR)

    if glow_rgb:
        overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        cx, cy = int(width * glow_center[0]), int(height * glow_center[1])
        max_r = int(min(width, height) * 0.62)
        for step in range(8, 0, -1):
            rad = int(max_r * (step / 8.0))
            alpha = int(14 * (9 - step) / 8.0)
            draw.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=(*glow_rgb, alpha))
        overlay = overlay.filter(ImageFilter.GaussianBlur(radius=max(16, min(width, height) // 18)))
        base = Image.alpha_composite(base.convert("RGBA"), overlay).convert("RGB")
    return base


def round_corners(img, radius):
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.size[0], img.size[1]], radius=radius, fill=255)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out


def wrap_text_px(draw, text, font, max_width, max_lines=2):
    text = str(text or "").strip()
    if not text:
        return []
    lines = []
    cur = ""
    for ch in text:
        candidate = cur + ch
        bbox = draw.textbbox((0, 0), candidate, font=font)
        if bbox[2] - bbox[0] <= max_width or not cur:
            cur = candidate
        else:
            lines.append(cur)
            cur = ch
            if len(lines) >= max_lines - 1:
                break
    if cur:
        if len(lines) == max_lines - 1:
            # Put remaining chars on last line with ellipsis if overflowing
            rest_start = sum(len(l) for l in lines)
            rem = text[rest_start:]
            while len(rem) > 1 and draw.textbbox((0, 0), rem + "…", font=font)[2] > max_width:
                rem = rem[:-1]
            if len(rem) < len(text[rest_start:]):
                rem = rem + "…"
            lines.append(rem)
        else:
            lines.append(cur)
    return lines[:max_lines]


def render_square_poster(meta, size=1000):
    theme = meta.get("theme") or {}
    cover_path = meta.get("coverPath") or ""
    if cover_path and os.path.exists(cover_path):
        return fit_cover_image(cover_path, (size, size))

    top_rgb = hex_rgb(theme.get("bgTop"), (18, 21, 31))
    bot_rgb = hex_rgb(theme.get("bgBottom"), (9, 11, 18))
    glow_rgb = hex_rgb(theme.get("glow"), (212, 163, 89))
    accent_rgb = hex_rgb(theme.get("accent"), (232, 185, 104))
    text_main = hex_rgb(theme.get("textMain"), (246, 242, 233))
    text_muted = hex_rgb(theme.get("textMuted"), (185, 178, 164))

    img = draw_vertical_gradient(size, size, top_rgb, bot_rgb, glow_rgb=glow_rgb, glow_center=(0.5, 0.34)).convert("RGBA")
    draw = ImageDraw.Draw(img)

    # Double cinema frame
    pad = int(size * 0.065)
    draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=int(size * 0.03), outline=(*accent_rgb, 110), width=max(2, size // 320))
    pad2 = pad + int(size * 0.022)
    draw.rounded_rectangle([pad2, pad2, size - pad2, size - pad2], radius=int(size * 0.02), outline=(*accent_rgb, 48), width=1)

    # Top badge: genre or audio drama tag
    genre = str(meta.get("genre") or "AI 多人广播剧").strip()
    kicker_font = load_font(max(18, int(size * 0.032)), bold=False)
    kb = draw.textbbox((0, 0), genre, font=kicker_font)
    kw, kh = kb[2] - kb[0], kb[3] - kb[1]
    bx = (size - kw) // 2 - 26
    by = int(size * 0.17)
    draw.rounded_rectangle([bx, by, bx + kw + 52, by + kh + 22], radius=999, fill=(*accent_rgb, 34), outline=(*accent_rgb, 130), width=1)
    draw.text(((size - kw) // 2, by + 9), genre, font=kicker_font, fill=(*accent_rgb, 240))

    # Decorative soundwave bars in center-top
    wave_y = int(size * 0.33)
    bar_count = 23
    bar_gap = max(6, size // 55)
    bar_w = max(4, size // 125)
    total_w = bar_count * bar_w + (bar_count - 1) * bar_gap
    wx0 = (size - total_w) // 2
    for i in range(bar_count):
        dist = abs(i - (bar_count - 1) / 2.0) / ((bar_count - 1) / 2.0)
        h = int((0.22 + 0.78 * (math.cos(dist * math.pi * 0.5) ** 1.6) * (0.65 + 0.35 * abs(math.sin(i * 1.15)))) * (size * 0.09))
        x = wx0 + i * (bar_w + bar_gap)
        alpha = int(120 + 120 * (1 - dist))
        draw.rounded_rectangle([x, wave_y - h // 2, x + bar_w, wave_y + h // 2], radius=bar_w, fill=(*accent_rgb, alpha))

    # Main title
    title = str(meta.get("title") or "未命名有声剧").strip()
    title_font = load_font(max(36, int(size * 0.082)), bold=True)
    title_lines = wrap_text_px(draw, title, title_font, int(size * 0.74), max_lines=2)
    ty = int(size * 0.45)
    for line in title_lines:
        lb = draw.textbbox((0, 0), line, font=title_font)
        lw, lh = lb[2] - lb[0], lb[3] - lb[1]
        draw.text(((size - lw) // 2, ty), line, font=title_font, fill=(*text_main, 255))
        ty += lh + int(size * 0.028)

    # Subtitle / episode title
    subtitle = str(meta.get("subtitle") or "").strip()
    if subtitle:
        sub_font = load_font(max(20, int(size * 0.038)), bold=False)
        sub_lines = wrap_text_px(draw, subtitle, sub_font, int(size * 0.72), max_lines=2)
        ty += int(size * 0.015)
        for line in sub_lines:
            lb = draw.textbbox((0, 0), line, font=sub_font)
            lw, lh = lb[2] - lb[0], lb[3] - lb[1]
            draw.text(((size - lw) // 2, ty), line, font=sub_font, fill=(*text_muted, 235))
            ty += lh + int(size * 0.018)

    # Footer: author & brand mark
    author = str(meta.get("author") or "").strip()
    foot_text = f"{author}  ·  声场 AI 有声剧" if author else "声场 · AI 有声剧工作台"
    foot_font = load_font(max(16, int(size * 0.028)), bold=False)
    fb = draw.textbbox((0, 0), foot_text, font=foot_font)
    fw = fb[2] - fb[0]
    draw.line([int(size * 0.34), int(size * 0.81), int(size * 0.66), int(size * 0.81)], fill=(*accent_rgb, 90), width=1)
    draw.text(((size - fw) // 2, int(size * 0.845)), foot_text, font=foot_font, fill=(*text_muted, 210))
    return img.convert("RGB")


def render_video_background(job):
    w, h = int(job["width"]), int(job["height"])
    theme = job.get("theme") or {}
    cover_path = job.get("coverPath") or ""
    aspect = job.get("aspect") or "landscape"
    top_rgb = hex_rgb(theme.get("bgTop"), (18, 21, 31))
    bot_rgb = hex_rgb(theme.get("bgBottom"), (9, 11, 18))
    glow_rgb = hex_rgb(theme.get("glow"), (212, 163, 89))
    accent_rgb = hex_rgb(theme.get("accent"), (232, 185, 104))
    text_main = hex_rgb(theme.get("textMain"), (246, 242, 233))
    text_muted = hex_rgb(theme.get("textMuted"), (185, 178, 164))

    # Atmospheric background: if user uploaded a custom cover, use soft-blurred dimmed cover as ambient backdrop
    if cover_path and os.path.exists(cover_path):
        backdrop = fit_cover_image(cover_path, (w, h)).filter(ImageFilter.GaussianBlur(radius=max(24, min(w, h) // 24)))
        tint = Image.new("RGBA", (w, h), (*bot_rgb, 198))
        bg = Image.alpha_composite(backdrop.convert("RGBA"), tint)
    else:
        bg = draw_vertical_gradient(w, h, top_rgb, bot_rgb, glow_rgb=glow_rgb, glow_center=(0.28 if aspect == "landscape" else 0.5, 0.3)).convert("RGBA")

    draw = ImageDraw.Draw(bg)
    poster = render_square_poster(job, size=720)
    layout = job["layout"]

    # Framed cover card + subtle border
    cx, cy, cs = int(layout["coverX"]), int(layout["coverY"]), int(layout["coverSize"])
    card = round_corners(poster.resize((cs, cs), Image.Resampling.LANCZOS), radius=max(16, cs // 16))
    # Soft drop shadow
    shadow = Image.new("RGBA", (cs + 36, cs + 36), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([18, 18, cs + 18, cs + 18], radius=max(16, cs // 16), fill=(0, 0, 0, 150))
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=14))
    bg.alpha_composite(shadow, (cx - 18, cy - 10))
    bg.alpha_composite(card, (cx, cy))
    draw.rounded_rectangle([cx, cy, cx + cs, cy + cs], radius=max(16, cs // 16), outline=(*accent_rgb, 115), width=2)

    # Typography block
    title = str(job.get("title") or "未命名作品").strip()
    subtitle = str(job.get("subtitle") or "").strip()
    genre = str(job.get("genre") or "AI 多人广播剧").strip()
    author = str(job.get("author") or "").strip()
    cast_line = str(job.get("castLine") or "").strip()

    if aspect == "landscape":
        tx = cx + cs + 52
        tw = w - tx - 72
        ty = cy + 12
        kicker_font = load_font(22)
        title_font = load_font(48, bold=True)
        sub_font = load_font(26)
        meta_font = load_font(20)
        draw.text((tx, ty), genre, font=kicker_font, fill=(*accent_rgb, 240))
        ty += 42
        for line in wrap_text_px(draw, title, title_font, tw, max_lines=2):
            draw.text((tx, ty), line, font=title_font, fill=(*text_main, 255))
            ty += 62
        if subtitle:
            ty += 6
            for line in wrap_text_px(draw, subtitle, sub_font, tw, max_lines=2):
                draw.text((tx, ty), line, font=sub_font, fill=(*text_muted, 235))
                ty += 38
        meta_parts = [p for p in [author and f"出品：{author}", cast_line and f"声演：{cast_line}"] if p]
        if meta_parts:
            ty += 12
            for part in meta_parts[:2]:
                for line in wrap_text_px(draw, part, meta_font, tw, max_lines=1):
                    draw.text((tx, ty), line, font=meta_font, fill=(*text_muted, 190))
                    ty += 30
    else:
        # Portrait or Square: centered typography below cover card
        tx_pad = 56 if aspect == "portrait" else 88
        tw = w - tx_pad * 2
        ty = cy + cs + (36 if aspect == "portrait" else 28)
        title_font = load_font(42 if aspect == "portrait" else 44, bold=True)
        sub_font = load_font(24 if aspect == "portrait" else 25)
        meta_font = load_font(19)
        for line in wrap_text_px(draw, title, title_font, tw, max_lines=2):
            lb = draw.textbbox((0, 0), line, font=title_font)
            draw.text(((w - (lb[2] - lb[0])) // 2, ty), line, font=title_font, fill=(*text_main, 255))
            ty += 54
        if subtitle:
            ty += 4
            for line in wrap_text_px(draw, subtitle, sub_font, tw, max_lines=1):
                lb = draw.textbbox((0, 0), line, font=sub_font)
                draw.text(((w - (lb[2] - lb[0])) // 2, ty), line, font=sub_font, fill=(*text_muted, 230))
                ty += 34
        info = "  ·  ".join([p for p in [genre, author] if p])
        if info:
            ty += 4
            lb = draw.textbbox((0, 0), info, font=meta_font)
            draw.text(((w - (lb[2] - lb[0])) // 2, ty), info, font=meta_font, fill=(*accent_rgb, 210))

    # Recessed waveform tray
    if job.get("showWaveform", True):
        wx, wy, ww, wh = int(layout["waveX"]), int(layout["waveY"]), int(layout["waveW"]), int(layout["waveH"])
        draw.rounded_rectangle([wx - 12, wy - 8, wx + ww + 12, wy + wh + 8], radius=16, fill=(0, 0, 0, 78), outline=(*accent_rgb, 48), width=1)
        # Subtle center baseline
        mid_y = wy + wh // 2
        draw.line([wx, mid_y, wx + ww, mid_y], fill=(*accent_rgb, 55), width=1)

    # Top-right subtle brand tag
    brand = "声场 · AI 有声剧"
    brand_font = load_font(18)
    bb = draw.textbbox((0, 0), brand, font=brand_font)
    draw.text((w - (bb[2] - bb[0]) - 36, 26), brand, font=brand_font, fill=(*text_muted, 150))

    bg.convert("RGB").save(job["bgOutputPath"], "PNG")


def render_subtitle_cards(job):
    layout = job["layout"]
    sw, sh = int(layout["subW"]), int(layout["subH"])
    out_dir = Path(job["subDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    theme = job.get("theme") or {}
    accent_rgb = hex_rgb(theme.get("accent"), (232, 185, 104))
    text_main = hex_rgb(theme.get("textMain"), (246, 242, 233))
    pill_bg = hex_rgb(theme.get("speakerPillBg"), (58, 44, 23))
    pill_text = hex_rgb(theme.get("speakerPillText"), (246, 214, 146))
    aspect = job.get("aspect") or "landscape"

    # Transparent blank card for silent intervals
    Image.new("RGBA", (sw, sh), (0, 0, 0, 0)).save(out_dir / "blank.png", "PNG")

    text_size = 34 if aspect == "landscape" else (32 if aspect == "portrait" else 34)
    speaker_size = 21 if aspect == "landscape" else 20
    text_font = load_font(text_size, bold=False)
    speaker_font = load_font(speaker_size, bold=True)

    for slot in job.get("subtitleCards") or []:
        card_id = slot["cardId"]
        lines = [str(l).strip() for l in (slot.get("lines") or []) if str(l).strip()][:2]
        speaker = str(slot.get("speaker") or "").strip()
        is_narrator = bool(slot.get("isNarrator"))

        img = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)

        # Translucent stage box
        box_top = 8
        box_bot = sh - 8
        draw.rounded_rectangle([0, box_top, sw, box_bot], radius=20, fill=(8, 10, 16, 206), outline=(*accent_rgb, 88), width=2)

        y_cursor = box_top + 16
        if speaker:
            sb = draw.textbbox((0, 0), speaker, font=speaker_font)
            pw = (sb[2] - sb[0]) + 28
            ph = (sb[3] - sb[1]) + 12
            px = (sw - pw) // 2
            bg_c = (42, 48, 64, 230) if is_narrator else (*pill_bg, 245)
            fg_c = (210, 216, 230, 255) if is_narrator else (*pill_text, 255)
            draw.rounded_rectangle([px, y_cursor, px + pw, y_cursor + ph], radius=999, fill=bg_c, outline=(*accent_rgb, 95), width=1)
            draw.text((px + 14, y_cursor + 5), speaker, font=speaker_font, fill=fg_c)
            y_cursor += ph + 12
        else:
            y_cursor += 18 if len(lines) == 1 else 6

        line_heights = []
        line_widths = []
        for ln in lines:
            lb = draw.textbbox((0, 0), ln, font=text_font)
            line_widths.append(lb[2] - lb[0])
            line_heights.append(lb[3] - lb[1])
        gap = 12
        total_text_h = sum(line_heights) + max(0, len(lines) - 1) * gap
        avail_h = (box_bot - 14) - y_cursor
        start_y = y_cursor + max(0, (avail_h - total_text_h) // 2)

        for idx, ln in enumerate(lines):
            tx = max(24, (sw - line_widths[idx]) // 2)
            # Crisp dark shadow for effortless legibility
            draw.text((tx + 2, start_y + 2), ln, font=text_font, fill=(0, 0, 0, 180))
            draw.text((tx, start_y), ln, font=text_font, fill=(*text_main, 255))
            start_y += line_heights[idx] + gap

        img.save(out_dir / f"cue-{card_id}.png", "PNG")


def main():
    if len(sys.argv) < 2:
        sys.exit("job json path required")
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        job = json.load(fh)
    mode = job.get("mode")
    if mode == "cover":
        poster = render_square_poster(job, size=int(job.get("size") or 1000))
        out_path = job["outputPath"]
        fmt = "JPEG" if out_path.lower().endswith((".jpg", ".jpeg")) else "PNG"
        poster.save(out_path, fmt, quality=92)
    elif mode == "video-pack":
        render_video_background(job)
        if job.get("burnSubtitles", True):
            render_subtitle_cards(job)
    else:
        sys.exit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
