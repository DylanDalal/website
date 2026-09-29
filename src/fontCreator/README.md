# Font Creator

A standalone handwriting-sheet converter. Edit the image in `input/`, run `main.py`, and receive a new TTF and WOFF2 in `output/v1/`, `output/v2/`, and so on. Earlier versions are never overwritten. It runs locally from the command line, and the same `converter.py` also powers the browser tool at [dylandalal.com/font](https://dylandalal.com/font).

On the website, `src/pages/FontCreator.js` starts `fontWorker.js`, which loads Python in the browser (Pyodide) and calls `web.py` — a thin wrapper around `converter.py`. Changes to `converter.py` or `layout.json` apply to both.

## Run

Requires Python 3.11 or newer. From any folder:

```sh
python3 "/Users/Dylan/Documents/GitHub/website/src/fontCreator/main.py"
```

Or, from this folder:

```sh
python3 main.py
```

The first run installs the pinned dependencies into a private `.venv/` here and requires internet access. Later runs work offline unless `requirements.txt` changes. No activation or website setup is needed. Dependencies: Pillow, NumPy, [Potracer](https://github.com/tatarize/potrace), [FontTools](https://fonttools.readthedocs.io/), and Brotli.

## Update the handwriting

1. Edit or replace `input/dalal-handwriting.png`. Keep letters in the same cells and preserve the canvas proportions. Resizing the entire sheet proportionally is supported.
2. Keep the background white or transparent and the handwriting dark. Avoid guide lines, labels, or extra marks inside the image.
3. Run `main.py` again.
4. Open the new version's `preview.html` or `preview.png` to review it.

The supplied layout maps these six rows, from left to right:

```text
A B C D E F G H I
J K L M N O P Q
R S T U V W X Y Z
a b c d e f g h i
j k l m n o p q
r s t u v w x y z
```

The final cell of rows two and five is unused. Dots on `i` and `j` belong inside their letters' cells. Keep letter positions relative to each row's baseline to preserve ascenders and descenders. `layout-preview.png` shows the cell boundaries in blue and baselines in red; use it as a reference, not as the input image.

Input can be PNG, JPEG, TIFF, BMP, or WebP; PNG is preferred. If several images are in `input/`, explicitly select one:

```sh
python3 main.py --image alternate-sheet.png
```

An absolute image path also works. Without `--image`, exactly one supported image must be present; the converter will not guess between images.

## Output

```text
src/fontCreator/
  main.py
  converter.py
  layout.json
  requirements.txt
  input/
    dalal-handwriting.png
  output/
    v1/
      DalalHandwriting-Regular.ttf
      DalalHandwriting-Regular.woff2
      font.css
      preview.html
      preview.png
      layout-preview.png
      source.png
      layout.json
      manifest.json
    v2/
      ...
```

`preview.html` embeds the web font, so you can open it directly without a server. `font.css` references the sibling WOFF2 using the CSS family `DalalHandwriting-Regular`. The TTF's installed family name is `Dalal Handwriting`. The source extension is retained when copying input.

Version numbers increase from the highest existing `vN` entry. A version is published only after both fonts are generated, decoded successfully, and previews are written. Failed builds leave existing versions intact. Concurrent builds are rejected. If a run is force-quit and leaves `output/.font-creator.lock`, remove that empty directory after confirming no converter is running.

Generated outputs and the private Python environment are ignored by Git. Source code, settings, and the input sheet can be committed. Outputs remain available locally until you delete them.

## Adjust settings or use another layout

Edit `layout.json`. Coordinates are measured on a **2048 × 1246 reference canvas**, and scale automatically to the actual image size. Change `reference_size`, `column_edges`, and `rows` together for a different arrangement. This is a template-based converter, not handwriting recognition; it assigns the drawing in each cell to the character specified for that cell.

| Setting | Purpose |
| --- | --- |
| `family_name` | Installed font family and output filenames. Keep stable to replace the existing font; change it for a distinct family. |
| `rows[].characters` | Characters assigned to consecutive cells. Add drawings and mapped cells for numbers or punctuation. |
| `rows[].top`, `bottom`, `baseline` | Cell boundaries and writing baseline, in reference pixels. |
| `column_edges` | Shared horizontal cell boundaries, in reference pixels. |
| `cap_height` | Median uppercase height in font units; all letters use the same scale to preserve proportions. |
| `side_bearing` | Space on each side of a letter, in font units. |
| `space_width` | Width of a typed space, in font units. |
| `threshold` | Darkness cutoff, 1–254. Higher values include lighter strokes. |
| `trace_width` | Maximum working image width. Default 3072 balances outline detail and speed. |
| `speckle_area` | Trace noise removal in working-image pixels. Reduce to preserve tiny marks. |
| `smoothing` | Curve smoothing, 0–1.334. Lower values keep more corners. |
| `curve_tolerance` | Curve simplification tolerance; lower values keep more outline detail. |
| `normalize_baseline` | `true` sits every letter on one baseline, ignoring how far it drifted from the ruled one. Each row's baseline is a line through the bottoms of its letters that never descend; a letter listed in `descenders` keeps its hang below that line only if it dips more than 8% of cap height. `false` uses `rows[].baseline` as drawn. |
| `descenders` | Letters allowed to hang below the baseline. Default `QJgjpqyfz`. |
| `slant` | Italic angle in degrees, −30 to 30. `0` is upright; any other value slants letters about the baseline and outputs an `Italic` style (`…-Italic.ttf`). |
| `x_height` | Font metadata for lowercase height; does not resize individual letters. |

Optional per-letter adjustments use font units (1000 units per em by default):

```json
"glyph_overrides": {
  "j": {"baseline_shift": 10},
  "A": {"left_bearing": 35, "right_bearing": 40}
}
```

A positive `baseline_shift` raises a glyph. Baseline shifts preserve its outline. Bearings adjust spacing around it. Settings are copied into each version for reference. Spacing is proportional, with configurable bearings; pair-specific kerning is not generated.

For separate configurations or output collections:

```sh
python3 main.py --config other-layout.json --output other-output
```

Explicit config/output paths are relative to your current working directory. Defaults always point to this Font Creator folder. Each run processes one sheet into one regular font in two formats.

The supplied sheet creates A–Z, a–z, a space, and a nonbreaking space. Numbers, punctuation, accents, and other symbols require additional drawings and layout entries. Unsupported characters fall back to another font in browsers. To update an installed font, install the new TTF and replace the previous copy; applications may need restarting. Replacing a web font may require refreshing its cached URL.

## Verify the converter

After running the main script once:

```sh
.venv/bin/python -m unittest discover -s tests -v
```

Tests use temporary input/output folders and check both font formats, counters and dots, descenders, version preservation, failed builds, and ambiguous inputs.
