"""Hermetic unit tests for the quality checks (no models, no downloads)."""
from __future__ import annotations

import numpy as np

from pipeline import checks as C


def make_scene(size=200, box=(50, 150), bg=255, fg=(180, 40, 40)):
    """White frame with a solid colored product square."""
    img = np.full((size, size, 3), bg, dtype=np.uint8)
    img[box[0]:box[1], box[0]:box[1]] = fg
    return img


def make_mask(size=200, box=(50, 150)):
    m = np.zeros((size, size), dtype=np.uint8)
    m[box[0]:box[1], box[0]:box[1]] = 255
    return m


class TestCutout:
    def test_good_mask_passes(self):
        chk, stats = C.check_cutout(make_mask())
        assert chk.passed, chk.detail
        assert 0.05 < stats["area_frac"] < 0.5
        assert stats["lcc_frac"] == 1.0

    def test_empty_mask_fails(self):
        chk, _ = C.check_cutout(np.zeros((100, 100), dtype=np.uint8))
        assert not chk.passed

    def test_full_frame_mask_fails(self):
        chk, _ = C.check_cutout(np.full((100, 100), 255, dtype=np.uint8))
        assert not chk.passed  # area_frac 1.0 > 0.90

    def test_scattered_noise_fails(self):
        m = np.zeros((100, 100), dtype=np.uint8)
        for i in range(0, 100, 20):  # many disconnected blobs
            m[i:i + 5, i:i + 5] = 255
        chk, _ = C.check_cutout(m)
        assert not chk.passed  # lcc_frac below 0.5


class TestAspect:
    def test_same_dims_pass(self):
        assert C.check_aspect(200, 200, 200, 200).passed

    def test_stretched_fails(self):
        assert not C.check_aspect(200, 200, 210, 200).passed

    def test_tiny_drift_passes(self):
        assert C.check_aspect(1000, 500, 1002, 501).passed


class TestColor:
    def test_identical_pixels_pass(self):
        img = make_scene()
        m = make_mask()
        chk = C.check_color(img, img.copy(), m)
        assert chk.passed, chk.detail
        assert "mean dE 0.00" in chk.detail

    def test_shifted_product_fails(self):
        img = make_scene()
        altered = img.copy()
        altered[50:150, 50:150] = (40, 40, 180)
        chk = C.check_color(img, altered, make_mask())
        assert not chk.passed

    def test_changes_outside_mask_do_not_matter(self):
        img = make_scene()
        altered = img.copy()
        altered[0:20, 0:20] = (0, 0, 0)  # corner, outside product core
        assert C.check_color(img, altered, make_mask()).passed

    def test_too_thin_mask_reports_insufficient(self):
        m = np.zeros((100, 100), dtype=np.uint8)
        m[50, :] = 255  # 1px line
        chk = C.check_color(make_scene(100), make_scene(100), m)
        assert not chk.passed
        assert "insufficient" in chk.detail


class TestOcr:
    @staticmethod
    def fake_ocr(text):
        return lambda img: [(t, 0.99) for t in text]

    def test_matching_labels_pass(self):
        fn_a = self.fake_ocr(["FIRE DUST", "HOT SAUCE"])
        fn_b = self.fake_ocr(["FIRE DUST", "HOT SAUCE!"])
        a = C.normalize_ocr_text(fn_a(None))
        b = C.normalize_ocr_text(fn_b(None))
        assert C.ocr_similarity(a, b) >= C.THRESHOLDS["ocr_similarity_min"]
        chk = C.check_ocr(a, make_scene(), fn_a)
        assert chk.passed

    def test_missing_label_fails(self):
        a = C.normalize_ocr_text([("GOLDEN HOUR", 0.99)])
        b = ""
        assert C.ocr_similarity(a, b) < C.THRESHOLDS["ocr_similarity_min"]

    def test_both_empty_passes(self):
        assert C.ocr_similarity("", "") == 1.0

    def test_low_confidence_boxes_dropped(self):
        text = C.normalize_ocr_text([("REAL LABEL", 0.99), ("noise", 0.10)])
        assert "REAL LABEL" in text
        assert "NOISE" not in text

    def test_punctuation_and_case_normalized(self):
        text = C.normalize_ocr_text([("morning-folk!", 0.99)])
        assert text == "MORNING FOLK"
