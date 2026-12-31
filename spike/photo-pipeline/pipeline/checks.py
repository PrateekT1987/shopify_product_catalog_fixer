"""Quality checks: cutout completeness, OCR label match, color difference,
aspect ratio. All thresholds live in THRESHOLDS and are surfaced in the report.
"""
from __future__ import annotations

import difflib
import re
import time

import cv2
import numpy as np

from .models import CheckResult

THRESHOLDS = {
    "mask_area_frac_min": 0.02,   # mask must cover at least this share of the frame
    "mask_area_frac_max": 0.90,   # and at most this (else it is not a cutout)
    "largest_component_frac_min": 0.50,  # dominant object, not scattered noise
    "border_touch_warn": 0.50,    # warning threshold, reported but not failing
    "ocr_similarity_min": 0.90,   # normalized text similarity original vs composite
    "ocr_score_min": 0.50,        # drop OCR boxes below this confidence
    "color_deltae_mean_max": 3.0, # mean Lab delta over the product core
    "color_core_px_min": 100,     # need at least this many core pixels to judge
    "color_erode_px": 5,
    "aspect_rel_diff_max": 0.005, # composite aspect vs original aspect
}


# ---------------------------------------------------------------- cutout

def check_cutout(mask: np.ndarray) -> tuple[CheckResult, dict]:
    """Heuristic completeness of the segmentation mask."""
    t0 = time.perf_counter()
    m = mask > 128
    total = int(m.sum())
    stats: dict = {}

    if total == 0:
        return CheckResult("cutout", False, "empty mask", time.perf_counter() - t0), stats

    h, w = mask.shape
    stats["area_frac"] = total / (h * w)

    n_labels, labels = cv2.connectedComponents(m.astype(np.uint8))
    sizes = np.bincount(labels.ravel())
    component_total = int(sizes[1:].sum())
    stats["components"] = max(0, n_labels - 1)
    stats["lcc_frac"] = float(sizes[1:].max()) / component_total if component_total else 0.0

    border = m.copy()
    border[2:-2, 2:-2] = False
    stats["border_touch"] = float(border.sum()) / total

    reasons = []
    ok = True
    if not (THRESHOLDS["mask_area_frac_min"] <= stats["area_frac"] <= THRESHOLDS["mask_area_frac_max"]):
        ok = False
        reasons.append(f"mask covers {stats['area_frac']:.1%} of frame (allowed "
                       f"{THRESHOLDS['mask_area_frac_min']:.0%}-{THRESHOLDS['mask_area_frac_max']:.0%})")
    if stats["lcc_frac"] < THRESHOLDS["largest_component_frac_min"]:
        ok = False
        reasons.append(f"largest component is {stats['lcc_frac']:.1%} of mask "
                       f"(min {THRESHOLDS['largest_component_frac_min']:.0%})")
    if stats["border_touch"] > THRESHOLDS["border_touch_warn"]:
        reasons.append(f"warn: {stats['border_touch']:.1%} of mask touches frame border")

    detail = "ok" if ok and not reasons else "; ".join(reasons) or "ok"
    return CheckResult("cutout", ok, detail, time.perf_counter() - t0), stats


# ---------------------------------------------------------------- aspect ratio

def check_aspect(w0: int, h0: int, w1: int, h1: int) -> CheckResult:
    t0 = time.perf_counter()
    r0, r1 = w0 / h0, w1 / h1
    rel = abs(r1 - r0) / r0
    passed = rel <= THRESHOLDS["aspect_rel_diff_max"]
    detail = f"aspect {r0:.4f} -> {r1:.4f} (rel diff {rel:.4%}, max {THRESHOLDS['aspect_rel_diff_max']:.1%})"
    return CheckResult("aspect", passed, detail, time.perf_counter() - t0)


# ---------------------------------------------------------------- color difference

def check_color(orig: np.ndarray, comp: np.ndarray, mask: np.ndarray) -> CheckResult:
    """Mean Lab difference over the eroded product core. Proves the composite
    kept the original product pixels."""
    t0 = time.perf_counter()
    m = (mask > 128).astype(np.uint8)
    e = THRESHOLDS["color_erode_px"]
    core = cv2.erode(m, np.ones((2 * e + 1, 2 * e + 1), np.uint8)) if e > 0 else m

    if int(core.sum()) < THRESHOLDS["color_core_px_min"]:
        return CheckResult("color", False, "insufficient product core to compare",
                           time.perf_counter() - t0)

    lab_o = cv2.cvtColor(orig, cv2.COLOR_RGB2LAB).astype(np.float32)
    lab_c = cv2.cvtColor(comp, cv2.COLOR_RGB2LAB).astype(np.float32)
    dist = np.sqrt(((lab_o - lab_c) ** 2).sum(axis=-1))
    vals = dist[core > 0]
    mean_d = float(vals.mean())
    p95 = float(np.percentile(vals, 95))
    passed = mean_d <= THRESHOLDS["color_deltae_mean_max"]
    detail = (f"mean dE {mean_d:.2f}, p95 {p95:.2f} "
              f"(max mean {THRESHOLDS['color_deltae_mean_max']:.1f})")
    return CheckResult("color", passed, detail, time.perf_counter() - t0)


# ---------------------------------------------------------------- OCR

def normalize_ocr_text(items: list[tuple[str, float]]) -> str:
    parts = [t for t, s in items if s >= THRESHOLDS["ocr_score_min"]]
    joined = " ".join(parts).upper()
    return re.sub(r"[^A-Z0-9 ]+", " ", joined).strip()


def ocr_similarity(a: str, b: str) -> float:
    if not a and not b:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()


def check_ocr(orig_text: str, comp: np.ndarray, ocr_fn) -> CheckResult:
    """Label text must survive compositing: similarity >= threshold, no text
    invented by the background. `orig_text` is the normalized OCR text of the
    original, computed once by the caller."""
    t0 = time.perf_counter()
    a = orig_text
    b = normalize_ocr_text(ocr_fn(comp))
    sim = ocr_similarity(a, b)
    if not a and b:
        detail = f"background invented text: {b[:40]!r}"
        return CheckResult("ocr", False, detail, time.perf_counter() - t0)
    passed = sim >= THRESHOLDS["ocr_similarity_min"]
    detail = f"sim {sim:.2f} (min {THRESHOLDS['ocr_similarity_min']:.2f}); original={a[:40]!r} composite={b[:40]!r}"
    return CheckResult("ocr", passed, detail, time.perf_counter() - t0)


def default_ocr_fn():
    """Lazy RapidOCR loader; returns fn(rgb_ndarray) -> [(text, score), ...]."""
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR()

    def fn(img_rgb: np.ndarray):
        result, _ = engine(cv2.cvtColor(img_rgb, cv2.COLOR_RGB2BGR))
        if not result:
            return []
        return [(str(r[1]), float(r[2])) for r in result]

    return fn
