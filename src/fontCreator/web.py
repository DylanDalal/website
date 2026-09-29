"""Browser entry point: runs converter.py under Pyodide and returns the font bytes."""
import json
from pathlib import Path
import tempfile

import converter


def build(image_path, layout_json):
    config = json.loads(layout_json)
    converter.validate_layout(config)
    source = Path(image_path)
    if source.suffix.lower() not in converter.IMAGE_EXTENSIONS:
        raise ValueError("Upload a PNG, JPEG, TIFF, BMP, or WebP image.")
    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        _, cells = converter.extract_cells(source, config)
        stem = converter.build_font(cells, config, folder, 1)
        return {"stem": stem, "characters": "".join(c["char"] for c in cells),
                "ttf": (folder / f"{stem}.ttf").read_bytes(),
                "woff2": (folder / f"{stem}.woff2").read_bytes()}
