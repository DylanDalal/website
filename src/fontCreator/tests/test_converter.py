import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw, ImageFont
from fontTools.ttLib import TTFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import converter


class ConverterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.input = self.root / "input"
        self.input.mkdir()
        self.output = self.root / "output"
        self.image = self.input / "sheet.png"
        self.config = json.loads((converter.ROOT / "layout.json").read_text())
        self.config.update(reference_size=[240, 240], column_edges=[0, 80, 160, 240],
                           rows=[dict(characters="ABi", top=0, bottom=120, baseline=100),
                                 dict(characters="jgp", top=120, bottom=240, baseline=200)])
        self.config_path = self.root / "layout.json"
        self.config_path.write_text(json.dumps(self.config))
        image = Image.new("RGBA", (240, 240), (255, 255, 255, 0))
        draw = ImageDraw.Draw(image)
        draw.rectangle((15, 30, 60, 99), fill="black")
        draw.rectangle((25, 40, 50, 89), fill=(255, 255, 255, 0))
        draw.rectangle((95, 30, 140, 99), fill="black")
        draw.rectangle((105, 40, 130, 55), fill=(255, 255, 255, 0))
        draw.rectangle((105, 70, 130, 89), fill=(255, 255, 255, 0))
        draw.rectangle((188, 55, 200, 99), fill="black")
        draw.rectangle((188, 30, 200, 40), fill="black")
        draw.rectangle((25, 155, 40, 220), fill="black")
        draw.rectangle((25, 135, 40, 145), fill="black")
        draw.rectangle((100, 160, 135, 220), fill="black")
        draw.rectangle((175, 155, 190, 220), fill="black")
        image.save(self.image)

    def generate(self):
        with contextlib.redirect_stdout(io.StringIO()):
            return converter.generate(self.image, self.config_path, self.output)

    def test_fonts_round_trip_with_holes_dots_and_descenders(self):
        version = self.generate()
        stem = "DalalHandwriting-Regular"
        expected = {ord(c) for c in "ABijgp"} | {32, 160}
        with TTFont(version / f"{stem}.ttf") as ttf, TTFont(version / f"{stem}.woff2") as woff:
            self.assertEqual(set(ttf.getBestCmap()), expected)
            self.assertEqual(ttf.getBestCmap(), woff.getBestCmap())
            self.assertEqual(ttf["hmtx"].metrics, woff["hmtx"].metrics)
            for char, contours in [("A", 2), ("B", 3), ("i", 2), ("j", 2)]:
                name = ttf.getBestCmap()[ord(char)]
                self.assertEqual(ttf["glyf"][name].numberOfContours, contours)
                self.assertEqual(ttf["glyf"][name].coordinates, woff["glyf"][name].coordinates)
            self.assertLess(ttf["glyf"][ttf.getBestCmap()[ord("j")]].yMin, 0)
            self.assertEqual(ttf["OS/2"].version, 4)
        # FreeType must render the counter as white, not merely store two contours.
        font = ImageFont.truetype(str(version / f"{stem}.ttf"), 100)
        mask = font.getmask("A")
        self.assertEqual(mask.getpixel((mask.size[0] // 2, mask.size[1] // 2)), 0)
        self.assertGreater(max(mask), 0)
        self.assertTrue((version / "preview.html").is_file())
        self.assertEqual((version / "source.png").read_bytes(), self.image.read_bytes())

    def drifting_sheet(self):
        """Second row written low: n sits 5px under the ruled baseline, p hangs 35px."""
        self.config["rows"][1]["characters"] = "jnp"
        self.config_path.write_text(json.dumps(self.config))
        image = Image.new("RGB", (240, 240), "white")
        draw = ImageDraw.Draw(image)
        for left in (15, 95, 175):
            draw.rectangle((left, 30, left + 45, 99), fill="black")
        draw.rectangle((25, 155, 40, 206), fill="black")
        draw.rectangle((25, 135, 40, 145), fill="black")
        draw.rectangle((100, 160, 135, 204), fill="black")
        draw.rectangle((175, 155, 190, 234), fill="black")
        image.save(self.image)

    def bottoms(self, version):
        with TTFont(next(version.glob("*.ttf"))) as font:
            return {c: font["glyf"][font.getBestCmap()[ord(c)]].yMin for c in "ABijnp"}

    def test_normalized_baseline_keeps_only_real_descenders(self):
        self.drifting_sheet()
        bottoms = self.bottoms(self.generate())
        for char in "ABin":
            self.assertAlmostEqual(bottoms[char], 0, delta=3)
        # j dips 2px past its neighbour: handwriting wobble, not a descender.
        self.assertAlmostEqual(bottoms["j"], 0, delta=3)
        self.assertAlmostEqual(bottoms["p"], -300, delta=15)

    def test_ruled_baseline_when_normalizing_is_off(self):
        self.drifting_sheet()
        self.config["normalize_baseline"] = False
        self.config_path.write_text(json.dumps(self.config))
        bottoms = self.bottoms(self.generate())
        self.assertAlmostEqual(bottoms["n"], -50, delta=15)
        self.assertAlmostEqual(bottoms["p"], -350, delta=15)

    def test_slant_leans_letters_and_marks_font_italic(self):
        upright = self.generate()
        self.config["slant"] = 12
        self.config_path.write_text(json.dumps(self.config))
        slanted = self.generate()
        self.assertTrue((slanted / "DalalHandwriting-Italic.woff2").is_file())
        with TTFont(next(upright.glob("*.ttf"))) as before, TTFont(next(slanted.glob("*.ttf"))) as after:
            a, b = before["glyf"]["uni0041"], after["glyf"]["uni0041"]
            self.assertEqual((a.yMin, a.yMax), (b.yMin, b.yMax))
            self.assertAlmostEqual(b.xMax - a.xMax, 149, delta=8)
            self.assertAlmostEqual(b.xMin, a.xMin, delta=8)
            self.assertEqual(before["hmtx"].metrics["uni0041"][0], after["hmtx"].metrics["uni0041"][0])
            self.assertEqual(after["post"].italicAngle, -12)
            self.assertEqual(after["name"].getDebugName(2), "Italic")
            self.assertTrue(after["OS/2"].fsSelection & 1)
            self.assertEqual(before["post"].italicAngle, 0)

    def test_invalid_slant_rejected(self):
        self.config["slant"] = 45
        with self.assertRaisesRegex(ValueError, "slant"):
            converter.validate_layout(self.config)

    def test_rerun_preserves_prior_version_and_updates_font(self):
        first = self.generate()
        first_font = next(first.glob("*.ttf")).read_bytes()
        with Image.open(self.image) as image:
            draw = ImageDraw.Draw(image)
            draw.rectangle((15, 30, 22, 99), fill=(255, 255, 255, 0))
            image.save(self.image)
        second = self.generate()
        self.assertEqual((first.name, second.name), ("v1", "v2"))
        self.assertEqual(next(first.glob("*.ttf")).read_bytes(), first_font)
        self.assertNotEqual(next(second.glob("*.ttf")).read_bytes(), first_font)
        with TTFont(next(first.glob("*.ttf"))) as before, TTFont(next(second.glob("*.ttf"))) as after:
            self.assertNotEqual(before["hmtx"].metrics["uni0041"], after["hmtx"].metrics["uni0041"])
        self.assertEqual(json.loads((second / "manifest.json").read_text())["version"], 2)

    def test_missing_letter_does_not_publish_or_consume_version(self):
        Image.new("RGB", (240, 240), "white").save(self.image)
        with self.assertRaisesRegex(ValueError, "No ink"):
            self.generate()
        self.assertEqual(list(self.output.iterdir()), [])
        self.assertEqual(converter.next_version(self.output), 1)

    def test_ambiguous_or_empty_input_requires_selection(self):
        self.assertEqual(converter.choose_image(self.input), self.image)
        second = self.input / "other.png"
        second.write_bytes(self.image.read_bytes())
        with self.assertRaisesRegex(ValueError, "found 2"):
            converter.choose_image(self.input)
        self.assertEqual(converter.choose_image(self.input, "sheet.png"), self.image.resolve())
        self.image.unlink()
        second.unlink()
        with self.assertRaisesRegex(ValueError, "found 0"):
            converter.choose_image(self.input)

    def test_duplicate_character_rejected(self):
        self.config["rows"][1]["characters"] = "jAp"
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            converter.validate_layout(self.config)

    def test_lock_and_version_gaps(self):
        self.output.mkdir()
        (self.output / "v2").mkdir()
        (self.output / "v10").mkdir()
        self.assertEqual(converter.next_version(self.output), 11)
        (self.output / ".font-creator.lock").mkdir()
        with self.assertRaisesRegex(ValueError, "Another build"):
            self.generate()
        self.assertTrue((self.output / ".font-creator.lock").is_dir())

    def test_proportional_resize_and_wrong_aspect_ratio(self):
        with Image.open(self.image) as image:
            image.resize((480, 480)).save(self.image)
        _, cells = converter.extract_cells(self.image, self.config)
        self.assertEqual(len(cells), 6)
        Image.new("RGB", (480, 300), "white").save(self.image)
        with self.assertRaisesRegex(ValueError, "aspect ratio"):
            converter.extract_cells(self.image, self.config)

    def test_failure_after_font_creation_cleans_partial_output(self):
        first = self.generate()
        saved_font = next(first.glob("*.ttf")).read_bytes()
        with patch.object(converter, "make_previews", side_effect=OSError("Preview write failed")):
            with self.assertRaisesRegex(OSError, "Preview write failed"):
                self.generate()
        self.assertEqual(list(self.output.iterdir()), [first])
        self.assertEqual(next(first.glob("*.ttf")).read_bytes(), saved_font)
        self.assertEqual(converter.next_version(self.output), 2)


if __name__ == "__main__":
    unittest.main()
