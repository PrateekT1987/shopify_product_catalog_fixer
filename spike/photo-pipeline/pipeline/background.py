"""Background loading and manifest handling.

Backgrounds are pre-generated per image model (spike scope: no runtime API
adapters). Each model directory holds one background per product stem plus an
optional manifest.json:

    {
      "model_id": "openrouter/bytedance-seed/seedream-5-5",
      "cost_usd_per_image": null,
      "images": { "product-1": { "latency_s": 12.3 } }
    }

Latency/cost are whatever the generation step actually measured; the report
shows "not recorded" when absent.
"""
from __future__ import annotations

import json
import os
from typing import Optional

from PIL import Image

EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff")


def _find(dir_path: str, stem: str) -> Optional[str]:
    for ext in EXTS:
        p = os.path.join(dir_path, stem + ext)
        if os.path.exists(p):
            return p
    return None


def load_manifest(dir_path: str) -> dict:
    p = os.path.join(dir_path, "manifest.json")
    if not os.path.exists(p):
        return {}
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f)


def load_background(dir_path: str, stem: str) -> Optional[Image.Image]:
    p = _find(dir_path, stem)
    if not p:
        return None
    return Image.open(p).convert("RGB")


def bg_meta(manifest: dict, stem: str) -> tuple[Optional[float], Optional[float]]:
    """(latency_s, cost_usd) recorded for this stem, or (None, None)."""
    latency = None
    entry = manifest.get("images", {}).get(stem)
    if isinstance(entry, dict) and isinstance(entry.get("latency_s"), (int, float)):
        latency = float(entry["latency_s"])
    cost = manifest.get("cost_usd_per_image")
    if isinstance(cost, (int, float)):
        cost = float(cost)
    else:
        cost = None
    return latency, cost


def cover_resize(bg: Image.Image, width: int, height: int) -> Image.Image:
    """Scale-and-center-crop the background to exactly (width, height).

    Only background pixels are altered here; the product is composited on top
    at its original scale and position.
    """
    scale = max(width / bg.width, height / bg.height)
    new_w, new_h = max(1, round(bg.width * scale)), max(1, round(bg.height * scale))
    bg = bg.resize((new_w, new_h), Image.LANCZOS)
    left = (new_w - width) // 2
    top = (new_h - height) // 2
    return bg.crop((left, top, left + width, top + height))
