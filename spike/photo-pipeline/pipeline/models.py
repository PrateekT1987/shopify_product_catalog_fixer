"""Shared result types for the photo-pipeline spike."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional


@dataclass
class CheckResult:
    name: str
    passed: bool
    detail: str
    latency_s: float = 0.0


@dataclass
class SegResult:
    """One segmentation option applied to one product photo."""
    option: str                      # e.g. "u2net"
    mask_ok: bool                    # segmentation itself ran and produced a mask
    mask_path: str = ""
    cutout_path: str = ""
    latency_s: float = 0.0
    error: str = ""
    checks: list[CheckResult] = field(default_factory=list)  # cutout completeness
    stats: dict = field(default_factory=dict)                 # area_frac, lcc_frac, border_touch


@dataclass
class CompositeResult:
    """One (segmentation option x background model) composite of one product."""
    seg_option: str
    bg_model: str                   # manifest key, e.g. "seedream-5-5"
    path: str = ""
    ok: bool = False
    error: str = ""
    composite_latency_s: float = 0.0
    bg_latency_s: Optional[float] = None   # from generation manifest, if recorded
    bg_cost_usd: Optional[float] = None    # from generation manifest, if recorded
    checks: list[CheckResult] = field(default_factory=list)  # ocr, color, aspect


@dataclass
class ImageResult:
    stem: str
    original_path: str
    width: int = 0
    height: int = 0
    segs: list[SegResult] = field(default_factory=list)
    composites: list[CompositeResult] = field(default_factory=list)

    @property
    def all_composites_ok(self) -> bool:
        return bool(self.composites) and all(c.ok and all(ch.passed for ch in c.checks) for c in self.composites)


@dataclass
class RunResult:
    input_dir: str
    seg_options: list[str]
    bg_models: list[str]
    images: list[ImageResult] = field(default_factory=list)
    thresholds: dict = field(default_factory=dict)
