"""Trace a fixed-layout handwriting sheet into versioned TrueType/web fonts."""
import argparse
from datetime import datetime, timezone
import html
import json
import math
from pathlib import Path
import re
import shutil
import statistics
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from potrace import Bitmap
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}
# Letters that may hang below the baseline, depending on the handwriting.
DESCENDERS = "QJgjpqyfz"
# Hang below the row's baseline, as a share of cap height, that counts as a descender.
DESCENDER_TOLERANCE = 0.08


def choose_image(input_dir, requested=None):
    if requested:
        candidate = Path(requested)
        if not candidate.is_absolute():
            candidate = input_dir / candidate
        if not candidate.is_file():
            raise ValueError(f"Image not found: {candidate}")
        return candidate.resolve()
    images = sorted(p for p in input_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS)
    if len(images) != 1:
        raise ValueError(f"Expected one image in {input_dir}; found {len(images)}. "
                         "Keep one sheet there, or select one with --image filename.png.")
    return images[0]


def validate_layout(config):
    width, height = config["reference_size"]
    if width <= 0 or height <= 0:
        raise ValueError("reference_size must contain positive dimensions.")
    edges = config["column_edges"]
    if len(edges) < 2 or edges[0] < 0 or edges[-1] > width or any(a >= b for a, b in zip(edges, edges[1:])):
        raise ValueError("column_edges must increase within reference_size.")
    seen = set()
    previous_bottom = 0
    for row in config["rows"]:
        if not 0 <= row["top"] < row["bottom"] <= height or row["top"] < previous_bottom:
            raise ValueError("Rows must be ordered, non-overlapping, and inside reference_size.")
        if not row["top"] <= row["baseline"] <= row["bottom"]:
            raise ValueError("Each baseline must be inside its row.")
        previous_bottom = row["bottom"]
        chars = row["characters"]
        if not chars or len(chars) >= len(edges):
            raise ValueError("Each row needs one cell per character.")
        for char in chars:
            if char.isspace() or ord(char) < 32 or char in seen:
                raise ValueError(f"Duplicate or unsupported character: {char!r}")
            seen.add(char)
    if not any(c.isupper() for c in seen):
        raise ValueError("Include at least one uppercase letter to calibrate cap height.")
    if not isinstance(config["family_name"], str) or not config["family_name"].strip():
        raise ValueError("family_name must not be empty.")
    limits = {"threshold": (1, 254), "trace_width": (512, 8192),
              "units_per_em": (16, 16384), "cap_height": (1, 10000),
              "x_height": (1, 10000), "side_bearing": (0, 2000),
              "space_width": (1, 10000), "speckle_area": (0, 100),
              "smoothing": (0, 1.334), "curve_tolerance": (0, 10)}
    for key, (low, high) in limits.items():
        value = config[key]
        if not isinstance(value, (int, float)) or not low <= value <= high:
            raise ValueError(f"{key} must be between {low} and {high}.")
    if not isinstance(config.get("normalize_baseline", True), bool):
        raise ValueError("normalize_baseline must be true or false.")
    slant = config.get("slant", 0)
    if isinstance(slant, bool) or not isinstance(slant, (int, float)) or not -30 <= slant <= 30:
        raise ValueError("slant must be between -30 and 30 degrees.")
    descenders = config.get("descenders", DESCENDERS)
    if not isinstance(descenders, str):
        raise ValueError("descenders must be a string of characters.")
    for char, override in config.get("glyph_overrides", {}).items():
        if char not in seen or not isinstance(override, dict):
            raise ValueError(f"Invalid glyph override: {char!r}")
        for key, value in override.items():
            if key not in {"baseline_shift", "left_bearing", "right_bearing"} or not isinstance(value, (int, float)) or not -2000 <= value <= 2000:
                raise ValueError(f"Invalid override for {char!r}: {key}")
    return seen


def extract_cells(image_path, config):
    with Image.open(image_path) as source:
        source = ImageOps.exif_transpose(source).convert("RGBA")
        white = Image.new("RGBA", source.size, "white")
        white.alpha_composite(source)
        sheet = white.convert("L")
    ref_width, ref_height = config["reference_size"]
    if abs((sheet.width / sheet.height) / (ref_width / ref_height) - 1) > 0.015:
        raise ValueError("Image aspect ratio does not match layout.json. Keep the same canvas "
                         "proportions, or update reference_size and the layout.")
    width = min(sheet.width, int(config["trace_width"]))
    sheet = sheet.resize((width, round(width * sheet.height / sheet.width)), Image.Resampling.LANCZOS)
    sx, sy = sheet.width / ref_width, sheet.height / ref_height
    ink = np.asarray(sheet) < config["threshold"]
    cells = []
    for row_index, row in enumerate(config["rows"]):
        for index, char in enumerate(row["characters"]):
            left, right = [round(x * sx) for x in config["column_edges"][index:index + 2]]
            top, bottom = round(row["top"] * sy), round(row["bottom"] * sy)
            crop = ink[top:bottom, left:right]
            ys, xs = np.where(crop)
            if not len(xs):
                raise ValueError(f"No ink found in the cell for {char!r}. Check the sheet and layout.")
            x0, x1, y0, y1 = int(xs.min()), int(xs.max()) + 1, int(ys.min()), int(ys.max()) + 1
            if x0 == 0 or y0 == 0 or x1 == crop.shape[1] or y1 == crop.shape[0]:
                raise ValueError(f"Ink touches the edge of the {char!r} cell. Move it inside its cell.")
            bitmap = Image.fromarray(np.where(crop[y0:y1, x0:x1], 0, 255).astype("uint8"))
            cells.append({"char": char, "bitmap": bitmap,
                          "baseline": row["baseline"] * sy - (top + y0),
                          "row": row_index, "center": left + (x0 + x1) / 2, "bottom": top + y1,
                          "box": (left, top, right, bottom), "row_baseline": row["baseline"] * sy})
    return sheet, cells


def normalize_baselines(cells, config):
    """Sit every letter on one baseline, keeping only real descenders below it.

    Handwriting drifts, so the sheet's ruled baseline is ignored. Letters that
    never descend mark where each row was actually written; a line through
    their bottoms is that row's baseline. A possible descender keeps its hang
    below that line if it has one, and otherwise sits on the baseline too.
    """
    descenders = config.get("descenders", DESCENDERS)
    tolerance = DESCENDER_TOLERANCE * statistics.median(
        c["bitmap"].height for c in cells if c["char"].isupper())
    for row in {c["row"] for c in cells}:
        members = [c for c in cells if c["row"] == row]
        anchors = [c for c in members if c["char"] not in descenders]
        xs, ys = [c["center"] for c in anchors], [c["bottom"] for c in anchors]
        if len(anchors) >= 3:
            slope, offset = np.polyfit(xs, ys, 1)
        elif anchors:
            slope, offset = 0, statistics.mean(ys)
        for cell in members:
            height = cell["bitmap"].height
            if cell in anchors:
                cell["baseline"] = height
            elif anchors:
                hang = cell["bottom"] - (slope * cell["center"] + offset)
                cell["baseline"] = height - hang if hang > tolerance else height
            # A row of nothing but possible descenders keeps the ruled baseline.


def trace_glyph(cell, scale, config):
    char = cell["char"]
    override = config.get("glyph_overrides", {}).get(char, {})
    left = override.get("left_bearing", config["side_bearing"])
    right = override.get("right_bearing", config["side_bearing"])
    shift = override.get("baseline_shift", 0)
    # A white border lets the tracer close strokes at the tight bitmap bounds.
    bitmap = ImageOps.expand(cell["bitmap"], border=2, fill=255)
    paths = Bitmap(bitmap).trace(turdsize=config["speckle_area"], alphamax=config["smoothing"],
                                opticurve=True, opttolerance=config["curve_tolerance"])
    target = TTGlyphPen(None)
    pen = Cu2QuPen(target, max_err=config["units_per_em"] / 1000)

    shear = math.tan(math.radians(config.get("slant", 0)))

    def point(p):
        y = (cell["baseline"] - (p.y - 2)) * scale + shift
        # Slanting about the baseline leans the letter without moving its foot.
        return ((p.x - 2) * scale + left + y * shear, y)

    for curve in paths:
        pen.moveTo(point(curve.start_point))
        for segment in curve:
            if segment.is_corner:
                pen.lineTo(point(segment.c))
                pen.lineTo(point(segment.end_point))
            else:
                pen.curveTo(point(segment.c1), point(segment.c2), point(segment.end_point))
        pen.closePath()
    glyph = target.glyph()
    if glyph.numberOfContours == 0:
        raise ValueError(f"Tracing removed all ink for {char!r}; lower speckle_area or check the image.")
    glyph.recalcBounds(None)
    advance = round(cell["bitmap"].width * scale + left + right)
    if not 0 < advance <= 65535:
        raise ValueError(f"Invalid advance width for {char!r}; check bearing overrides.")
    return glyph, (advance, glyph.xMin)


def build_font(cells, config, destination, version):
    if config.get("normalize_baseline", True):
        normalize_baselines(cells, config)
    slant = config.get("slant", 0)
    style = "Italic" if slant else "Regular"
    heights = [c["bitmap"].height for c in cells if c["char"].isupper()]
    scale = config["cap_height"] / statistics.median(heights)
    missing = TTGlyphPen(None)
    for points in [[(60, 0), (60, 700), (440, 700), (440, 0)],
                   [(110, 50), (390, 50), (390, 650), (110, 650)]]:
        missing.moveTo(points[0])
        for point in points[1:]:
            missing.lineTo(point)
        missing.closePath()
    glyphs = {".notdef": missing.glyph(), "space": TTGlyphPen(None).glyph()}
    metrics = {".notdef": (500, 60), "space": (round(config["space_width"]), 0)}
    cmap = {32: "space", 160: "space"}
    for cell in cells:
        name = f"uni{ord(cell['char']):04X}"
        glyphs[name], metrics[name] = trace_glyph(cell, scale, config)
        cmap[ord(cell["char"])] = name
        print(f"  Traced {cell['char']}", flush=True)
    for glyph in glyphs.values():
        glyph.recalcBounds(None)
    ascent = max(900, max(getattr(g, "yMax", 0) for g in glyphs.values()) + 60)
    descent = min(-250, min(getattr(g, "yMin", 0) for g in glyphs.values()) - 60)
    builder = FontBuilder(round(config["units_per_em"]), isTTF=True)
    builder.setupGlyphOrder(list(glyphs))
    builder.setupCharacterMap(cmap)
    builder.setupGlyf(glyphs)
    builder.setupHorizontalMetrics(metrics)
    builder.setupHorizontalHeader(ascent=ascent, descent=descent, caretSlopeRise=1000,
                                  caretSlopeRun=round(1000 * math.tan(math.radians(slant))))
    family = config["family_name"].strip()
    slug = re.sub(r"[^A-Za-z0-9]", "", family)[:40] or "Handwriting"
    # Stable family name supports replacement; unique IDs distinguish each build.
    builder.setupNameTable({"familyName": family, "styleName": style,
                            "uniqueFontIdentifier": f"{slug}-{style}-v{version}",
                            "fullName": f"{family} {style}", "psName": f"{slug}-{style}",
                            "version": f"Version {version}.000"})
    builder.setupOS2(version=4, sTypoAscender=ascent, sTypoDescender=descent, sTypoLineGap=0,
                    usWinAscent=ascent, usWinDescent=-descent,
                    sxHeight=round(config["x_height"]), sCapHeight=round(config["cap_height"]),
                    fsType=0, fsSelection=0x81 if slant else 0xC0, usWeightClass=400)
    builder.setupPost(italicAngle=-slant)
    builder.setupMaxp()
    builder.font["head"].fontRevision = float(min(version, 32767))
    builder.font["head"].macStyle = 2 if slant else 0
    stem = f"{slug}-{style}"
    ttf_path = destination / f"{stem}.ttf"
    builder.save(ttf_path)
    with TTFont(ttf_path) as web_font:
        web_font.flavor = "woff2"
        web_font.save(destination / f"{stem}.woff2")
    # Decode both files before publishing a version, including the compressed outlines.
    for extension in ("ttf", "woff2"):
        with TTFont(destination / f"{stem}.{extension}") as check:
            check.ensureDecompiled()
            if set(check.getBestCmap()) != set(cmap):
                raise ValueError(f"Character map verification failed for {extension}.")
    return stem


def make_previews(destination, stem, sheet, cells, config, version):
    overlay = sheet.convert("RGB")
    draw = ImageDraw.Draw(overlay)
    for cell in cells:
        left, top, right, bottom = cell["box"]
        draw.rectangle((left, top, right - 1, bottom - 1), outline="#28a0b0", width=2)
        draw.line((left, cell["row_baseline"], right, cell["row_baseline"]), fill="#dc7764", width=2)
        draw.text((left + 8, top + 8), cell["char"], fill="#007080", font_size=24)
    overlay.save(destination / "layout-preview.png")
    sample = Image.new("RGB", (1600, 1000), "#faf7ef")
    draw = ImageDraw.Draw(sample)
    draw.text((70, 36), f"{config['family_name']} / v{version}", fill="#6b6258", font_size=26)
    lines = ["ABCDEFGHIJKLM", "NOPQRSTUVWXYZ", "abcdefghijklm", "nopqrstuvwxyz",
             "The quick brown fox", "jumps over the lazy dog"]
    for index, line in enumerate(lines):
        font = ImageFont.truetype(str(destination / f"{stem}.ttf"), 105)
        draw.text((70, 115 + index * 140), line, font=font, fill="#201f1b")
    sample.save(destination / "preview.png")
    css = (f'@font-face {{\n  font-family: "{stem}";\n  src: url("./{stem}.woff2") format("woff2");\n'
           f'  font-style: {"italic" if config.get("slant", 0) else "normal"};\n'
           '  font-weight: 400;\n  font-display: swap;\n}\n')
    (destination / "font.css").write_text(css, encoding="utf-8")
    # Embed the font so opening the HTML directly works without a local server.
    import base64
    encoded = base64.b64encode((destination / f"{stem}.woff2").read_bytes()).decode("ascii")
    family = html.escape(config["family_name"])
    supported = html.escape("".join(c["char"] for c in cells))
    page = f'''<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{family} — v{version}</title><style>
@font-face {{font-family: HandwritingPreview;src:url(data:font/woff2;base64,{encoded}) format('woff2')}}
*{{box-sizing:border-box}}body{{max-width:1100px;margin:60px auto;padding:0 28px;background:#faf7ef;color:#201f1b;font:16px system-ui}}
h1{{font-size:25px}}p{{line-height:1.6}}.sample{{font-family:HandwritingPreview;font-size:64px;line-height:1.5;overflow-wrap:anywhere}}
textarea{{width:100%;min-height:240px;padding:20px;border:1px solid #c8bdac;background:#fffdf6;color:inherit;resize:vertical}}
label{{display:block;margin:24px 0 8px}}input{{width:250px}}small{{color:#6b6258}}
</style><h1>{family} <small>v{version}</small></h1>
<p>Letters traced from your image. Edit the sample below to check the spacing.</p>
<p class="sample">ABCDEFGHIJKLMNOPQRSTUVWXYZ<br>abcdefghijklmnopqrstuvwxyz</p>
<label for="size">Preview size <output id="size-value">64</output> px</label>
<input id="size" type="range" min="16" max="140" value="64">
<label for="sample">Try your own text</label>
<textarea id="sample" class="sample" spellcheck="false">The quick brown fox
jumps over the lazy dog</textarea>
<p><small>Included characters: {supported}, space and nonbreaking space. Other characters use a fallback font.</small></p>
<script>document.getElementById('size').addEventListener('input',e=>{{
document.getElementById('size-value').textContent=e.target.value;
document.querySelectorAll('.sample').forEach(el=>el.style.fontSize=e.target.value+'px');
}});</script></html>'''
    (destination / "preview.html").write_text(page, encoding="utf-8")


def next_version(output):
    versions = [int(p.name[1:]) for p in output.iterdir() if re.fullmatch(r"v[1-9][0-9]*", p.name)]
    return max(versions, default=0) + 1


def generate(image_path, config_path, output):
    config = json.loads(config_path.read_text(encoding="utf-8"))
    validate_layout(config)
    output.mkdir(parents=True, exist_ok=True)
    # Exclusive lock prevents simultaneous runs from claiming the same version.
    lock = output / ".font-creator.lock"
    try:
        lock.mkdir()
    except FileExistsError:
        raise ValueError(f"Another build is active. If a previous run was force-quit, remove {lock} and retry.") from None
    try:
        version = next_version(output)
        destination = output / f"v{version}"
        with tempfile.TemporaryDirectory(prefix=".building-", dir=output) as temporary:
            staging = Path(temporary)
            source = staging / ("source" + image_path.suffix.lower())
            shutil.copy2(image_path, source)
            sheet, cells = extract_cells(source, config)
            print(f"Generating v{version} from {image_path.name} ({len(cells)} letters)…", flush=True)
            stem = build_font(cells, config, staging, version)
            make_previews(staging, stem, sheet, cells, config, version)
            (staging / "layout.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
            manifest = {"version": version, "family": config["family_name"],
                        "created_at": datetime.now(timezone.utc).isoformat(),
                        "input_filename": image_path.name, "characters": "".join(c["char"] for c in cells),
                        "fonts": [f"{stem}.ttf", f"{stem}.woff2"]}
            (staging / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            staging.rename(destination)
        return destination
    finally:
        lock.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", help="Filename in input/ (or an absolute image path).")
    parser.add_argument("--config", type=Path, default=ROOT / "layout.json", help="Alternate layout JSON path.")
    parser.add_argument("--output", type=Path, default=ROOT / "output", help="Alternate output directory.")
    args = parser.parse_args()
    try:
        image_path = choose_image(ROOT / "input", args.image)
        result = generate(image_path, args.config, args.output)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"Font Creator: {exc}", file=sys.stderr)
        return 1
    print(f"\nCreated {result}\nOpen preview.html or preview.png to review the font.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
