"""Hermetic unit tests for compositing: pixel preservation, shadow, dimensions."""
from __future__ import annotations

import numpy as np

from pipeline import composite as K


def scene(size=240, box=(60, 180)):
    prod = np.full((size, size, 3), 250, dtype=np.uint8)
    prod[box[0]:box[1], box[0]:box[1]] = (120, 60, 30)
    bg = np.full((size, size, 3), 200, dtype=np.uint8)
    mask = np.zeros((size, size), dtype=np.uint8)
    mask[box[0]:box[1], box[0]:box[1]] = 255
    return prod, bg, mask, box


class TestComposite:
    def test_dimensions_preserved(self):
        prod, bg, mask, _ = scene()
        out = K.composite(prod, mask, bg)
        assert out.shape == prod.shape

    def test_product_core_pixels_unchanged(self):
        prod, bg, mask, box = scene()
        out = K.composite(prod, mask, bg)
        core = (slice(box[0] + 10, box[1] - 10), slice(box[0] + 10, box[1] - 10))
        assert np.array_equal(out[core], prod[core]), "product pixels must not be altered"

    def test_far_background_untouched(self):
        prod, bg, mask, _ = scene()
        out = K.composite(prod, mask, bg)
        corner = (slice(0, 20), slice(0, 20))
        assert np.array_equal(out[corner], bg[corner])

    def test_shadow_darkens_background_under_product(self):
        prod, bg, mask, box = scene()
        out = K.composite(prod, mask, bg)
        # sample a strip just below the product base that is still inside the
        # shadow band: it must be darker than the original background
        y = min(box[1] + 6, out.shape[0] - 1)
        strip = out[y, box[0]:box[1]]
        strip_bg = bg[y, box[0]:box[1]]
        assert strip.mean() < strip_bg.mean(), "contact shadow must darken the background"

    def test_shape_mismatch_raises(self):
        prod = np.zeros((100, 100, 3), np.uint8)
        bg = np.zeros((90, 90, 3), np.uint8)
        mask = np.zeros((100, 100), np.uint8)
        try:
            K.composite(prod, mask, bg)
            raised = False
        except ValueError:
            raised = True
        assert raised


class TestShadow:
    def test_no_mask_means_no_shadow(self):
        shadow = K.contact_shadow(np.zeros((100, 100), np.uint8))
        assert float(shadow.max()) == 0.0

    def test_shadow_stays_within_opacity(self):
        mask = np.zeros((200, 200), np.uint8)
        mask[50:150, 50:150] = 255
        shadow = K.contact_shadow(mask)
        assert 0 < float(shadow.max()) <= K.SHADOW_OPACITY + 1e-6
