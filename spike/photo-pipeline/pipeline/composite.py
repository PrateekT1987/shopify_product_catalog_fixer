"""Compositing: original product pixels + natural contact shadow on a generated
background.

Rules honored here:
  - Product RGB pixels are copied unchanged from the original image (through
    the segmentation alpha); no regeneration, no color shift.
  - Only the background is resized/cropped, and only the shadow darkens it.
"""
from __future__ import annotations

import cv2
import numpy as np

FEATHER_SIGMA = 1.2
SHADOW_OPACITY = 0.42
SHADOW_SQUASH = 0.22
SHADOW_BLUR_FRAC = 0.30


def feather_mask(mask: np.ndarray) -> np.ndarray:
    """Anti-alias the mask edge without growing the cutout.

    min(gaussian_blur(mask), mask): the interior stays 255, the outer edge gets
    a soft falloff, and the mask never expands past the segmentation.
    """
    soft = cv2.GaussianBlur(mask, (0, 0), FEATHER_SIGMA)
    return np.minimum(soft, mask)


def contact_shadow(mask: np.ndarray) -> np.ndarray:
    """Soft darkened silhouette under the product base (float 0..opacity)."""
    h, w = mask.shape
    canvas = np.zeros((h, w), dtype=np.float32)
    ys, xs = np.nonzero(mask > 128)
    if ys.size == 0:
        return canvas

    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    bw, bh = x1 - x0 + 1, y1 - y0 + 1

    sil = (mask[y0:y1 + 1, x0:x1 + 1] > 128).astype(np.float32)
    shadow_h = max(6, int(bh * SHADOW_SQUASH))
    shadow = cv2.resize(sil, (bw, shadow_h), interpolation=cv2.INTER_AREA)

    k = max(5, int(max(bw, shadow_h) * SHADOW_BLUR_FRAC) | 1)
    shadow = cv2.GaussianBlur(shadow, (k, k), 0)
    peak = float(shadow.max())
    if peak > 0:
        shadow = shadow / peak

    # Straddle the base line so the shadow reads as contact, not a decal.
    sy = min(max(0, y1 - shadow_h // 2), h - shadow_h)
    region = canvas[sy:sy + shadow_h, x0:x1 + 1]
    canvas[sy:sy + shadow_h, x0:x1 + 1] = np.maximum(region, shadow)
    return canvas * SHADOW_OPACITY


def composite(rgb: np.ndarray, mask: np.ndarray, bg: np.ndarray) -> np.ndarray:
    """Blend the original product onto the background with a contact shadow.

    rgb, bg: HxWx3 uint8, all the same shape. mask: HxW uint8 0-255.
    Returns HxWx3 uint8.
    """
    if rgb.shape != bg.shape:
        raise ValueError(f"shape mismatch: product {rgb.shape} vs background {bg.shape}")

    alpha = feather_mask(mask).astype(np.float32) / 255.0
    shadow = contact_shadow(mask)

    out = bg.astype(np.float32) * (1.0 - shadow[..., None])
    fg = rgb.astype(np.float32)
    out = fg * alpha[..., None] + out * (1.0 - alpha[..., None])
    return np.clip(out, 0, 255).astype(np.uint8)
