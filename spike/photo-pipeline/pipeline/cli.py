"""Command-line entry point.

    .venv/bin/python -m pipeline.cli \
        --input assets/products --backgrounds assets/backgrounds --out out

For every product photo: run each segmentation option, composite onto each
background model's pre-generated background (matched by filename stem), run
the quality checks, and write out/report.html + out/results.json.
"""
from __future__ import annotations

import argparse
import os
import time
from dataclasses import asdict
from pathlib import Path

import numpy as np
from PIL import Image

from . import background as bgmod
from . import checks as C
from . import composite as K
from . import report as R
from . import segment as S
from .models import CheckResult, CompositeResult, ImageResult, RunResult, SegResult

PRODUCT_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="product photo composite spike")
    ap.add_argument("--input", required=True, help="folder of product photos")
    ap.add_argument("--backgrounds", required=True,
                    help="folder containing one subfolder per background model")
    ap.add_argument("--out", default="out", help="output folder (report + images)")
    ap.add_argument("--seg", default=",".join(S.SUPPORTED),
                    help="comma-separated segmentation options")
    ap.add_argument("--bg", default="",
                    help="comma-separated background model subfolders (default: all)")
    return ap.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    seg_options = [s.strip() for s in args.seg.split(",") if s.strip()]
    for s in seg_options:
        if s not in S.SUPPORTED:
            print(f"unsupported segmentation option: {s} (supported: {S.SUPPORTED})")
            return 2

    bg_root = Path(args.backgrounds)
    bg_models = ([m.strip() for m in args.bg.split(",") if m.strip()]
                 or sorted(d.name for d in bg_root.iterdir() if d.is_dir()))
    manifests = {m: bgmod.load_manifest(str(bg_root / m)) for m in bg_models}

    out = Path(args.out)
    img_dir = out / "images"
    img_dir.mkdir(parents=True, exist_ok=True)

    products = sorted(p for p in Path(args.input).iterdir()
                     if p.suffix.lower() in PRODUCT_EXTS)
    if not products:
        print(f"no product photos found in {args.input}")
        return 2

    ocr_fn = C.default_ocr_fn()
    run = RunResult(input_dir=str(args.input), seg_options=seg_options,
                   bg_models=bg_models, thresholds=C.THRESHOLDS)
    t_run = time.perf_counter()

    for p in products:
        stem = p.stem
        rgb = Image.open(p).convert("RGB")
        w, h = rgb.size
        orig_np = np.asarray(rgb)

        orig_copy = img_dir / f"{stem}-original{p.suffix.lower()}"
        rgb.save(orig_copy)
        img_result = ImageResult(stem=stem, original_path=str(orig_copy.relative_to(out)),
                                 width=w, height=h)

        # --- segmentation options
        segs: list[SegResult] = []
        masks: dict[str, np.ndarray] = {}
        for opt in seg_options:
            try:
                mask_img, seg_lat = S.segment(rgb, opt)
                mask = np.asarray(mask_img)
                masks[opt] = mask
                cutout = S.cutout_rgba(rgb, mask_img)
                cutout_path = img_dir / f"{stem}-{opt}-cutout.png"
                cutout.save(cutout_path)
                chk, stats = C.check_cutout(mask)
                segs.append(SegResult(option=opt, mask_ok=True,
                                      mask_path=str(cutout_path.relative_to(out)),
                                      cutout_path=str(cutout_path.relative_to(out)),
                                      latency_s=seg_lat, checks=[chk], stats=stats))
                print(f"[{stem}] seg={opt} ok cutout={'PASS' if chk.passed else 'FAIL'} ({seg_lat:.2f}s)")
            except Exception as e:  # segmentation failure is data, not a crash
                segs.append(SegResult(option=opt, mask_ok=False, error=str(e)))
                print(f"[{stem}] seg={opt} FAILED: {e}")

        # --- composites per (seg x background model)
        orig_text = None  # OCR of the original, computed lazily once
        for model in bg_models:
            manifest = manifests.get(model, {})
            bg_img = bgmod.load_background(str(bg_root / model), stem)
            for seg in segs:
                comp = CompositeResult(seg_option=seg.option, bg_model=model)
                comp.bg_latency_s, comp.bg_cost_usd = bgmod.bg_meta(manifest, stem)
                if not seg.mask_ok:
                    comp.error = f"segmentation failed: {seg.error}"
                    img_result.composites.append(comp)
                    continue
                if bg_img is None:
                    comp.error = f"no background for stem '{stem}' in model '{model}'"
                    img_result.composites.append(comp)
                    print(f"[{stem}] {seg.option}x{model}: {comp.error}")
                    continue

                bg_fit = np.asarray(bgmod.cover_resize(bg_img, w, h))
                t0 = time.perf_counter()
                comp_np = K.composite(orig_np, masks[seg.option], bg_fit)
                comp.composite_latency_s = time.perf_counter() - t0

                comp_path = img_dir / f"{stem}-{seg.option}-{model}.png"
                Image.fromarray(comp_np).save(comp_path)
                comp.path = str(comp_path.relative_to(out))
                comp.ok = True

                comp.checks.append(C.check_aspect(w, h, comp_np.shape[1], comp_np.shape[0]))
                comp.checks.append(C.check_color(orig_np, comp_np, masks[seg.option]))
                if orig_text is None:
                    orig_text = C.normalize_ocr_text(ocr_fn(orig_np))
                comp.checks.append(C.check_ocr(orig_text, comp_np, ocr_fn))

                ok = all(c.passed for c in comp.checks)
                print(f"[{stem}] {seg.option}x{model}: {'PASS' if ok else 'FAIL'} "
                      f"({comp.composite_latency_s:.2f}s)")
                img_result.composites.append(comp)

        img_result.segs = segs
        run.images.append(img_result)

    R.dump_json(run, str(out / "results.json"))
    R.render(run, str(out / "report.html"))

    total = time.perf_counter() - t_run
    n_comp = sum(len(i.composites) for i in run.images)
    n_ok = sum(1 for i in run.images for c in i.composites
               if c.ok and all(ch.passed for ch in c.checks))
    print(f"\ndone: {n_ok}/{n_comp} composites passed all checks "
          f"({len(run.images)} products, {total:.1f}s)")
    print(f"report: {out / 'report.html'}")
    print(f"data:    {out / 'results.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
