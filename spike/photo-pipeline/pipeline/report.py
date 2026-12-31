"""Static HTML report: side-by-side originals, cutouts and composites with
pass/fail chips, latencies and costs, plus a summary matrix of the compared
segmentation options and background models.
"""
from __future__ import annotations

import dataclasses
import html
import json
from datetime import datetime, timezone

from .models import CheckResult, RunResult


def _esc(s) -> str:
    return html.escape(str(s))


def _chip(chk: CheckResult) -> str:
    cls = "pass" if chk.passed else "fail"
    return (f'<span class="chip {cls}" title="{_esc(chk.detail)}">'
            f'{_esc(chk.name)}: {"PASS" if chk.passed else "FAIL"}</span>')


def _fmt_cost(cost) -> str:
    return f"${cost:.4f}" if cost is not None else "not exposed"


def _fmt_lat(v) -> str:
    return f"{v:.2f}s" if v is not None else "n/a"


def _seg_summary(run: RunResult) -> str:
    rows = []
    for opt in run.seg_options:
        segs = [s for img in run.images for s in img.segs if s.option == opt]
        done = [s for s in segs if s.mask_ok]
        cut_pass = sum(1 for s in done if s.checks and all(c.passed for c in s.checks))
        lat = sum(s.latency_s for s in done) / len(done) if done else None
        rows.append(
            f"<tr><td>{_esc(opt)}</td><td>{len(done)}/{len(segs)}</td>"
            f"<td>{cut_pass}/{len(done)}</td><td>{_fmt_lat(lat)}</td><td>$0.00 (local CPU)</td></tr>"
        )
    return ("<table><tr><th>segmentation option</th><th>ran</th><th>cutout pass</th>"
            "<th>mean seg latency</th><th>seg cost/img</th></tr>" + "".join(rows) + "</table>")


def _bg_summary(run: RunResult) -> str:
    rows = []
    for model in run.bg_models:
        comps = [c for img in run.images for c in img.composites if c.bg_model == model]
        ok = sum(1 for c in comps if c.ok and all(ch.passed for ch in c.checks))
        lats = [c.bg_latency_s for c in comps if c.bg_latency_s is not None]
        lat = sum(lats) / len(lats) if lats else None
        cost = next((c.bg_cost_usd for c in comps if c.bg_cost_usd is not None), None)
        rows.append(
            f"<tr><td>{_esc(model)}</td><td>{ok}/{len(comps)}</td>"
            f"<td>{_fmt_lat(lat)}</td><td>{_fmt_cost(cost)}</td></tr>"
        )
    return ("<table><tr><th>background model</th><th>composites passing all checks</th>"
            "<th>bg gen latency (probe)</th><th>bg cost/img</th></tr>" + "".join(rows) + "</table>")


def _thresholds(run: RunResult) -> str:
    rows = "".join(f"<tr><td>{_esc(k)}</td><td>{_esc(v)}</td></tr>" for k, v in run.thresholds.items())
    return f"<table class='thr'><tr><th>threshold</th><th>value</th></tr>{rows}</table>"


def _image_section(img) -> str:
    cards = []
    for c in img.composites:
        if not c.ok:
            chips = f'<span class="chip fail">error: {_esc(c.error)}</span>'
            body = '<div class="img missing">missing</div>'
        else:
            chips = "".join(_chip(chk) for chk in c.checks)
            body = f'<img src="{_esc(c.path)}" loading="lazy">'
        lat_bits = [f"composite {_fmt_lat(c.composite_latency_s)}"]
        if c.bg_latency_s is not None:
            lat_bits.append(f"bg gen {_fmt_lat(c.bg_latency_s)}")
        cards.append(
            f'<div class="card"><div class="card-title">{_esc(c.seg_option)} x {_esc(c.bg_model)}</div>'
            f"{body}<div class='chips'>{chips}</div>"
            f"<div class='lat'>{_esc(' | '.join(lat_bits))} | cost/img {_fmt_cost(c.bg_cost_usd)}</div></div>"
        )

    cutouts = "".join(
        f'<div class="card"><div class="card-title">cutout: {_esc(s.option)}</div>'
        + (f'<img src="{_esc(s.mask_path)}" loading="lazy">'
           f'<div class="chips">{"".join(_chip(chk) for chk in s.checks)}</div>'
           f"<div class='lat'>seg {_fmt_lat(s.latency_s)}</div>" if s.mask_ok
           else f'<div class="img missing">{_esc(s.error)}</div>')
        + "</div>"
        for s in img.segs
    )

    return (
        f'<section><h2>{_esc(img.stem)} <span class="dims">{img.width}x{img.height}px</span></h2>'
        f'<div class="row">'
        f'<div class="card"><div class="card-title">original</div>'
        f'<img src="{_esc(img.original_path)}" loading="lazy"></div>'
        f"{cutouts}</div>"
        f'<div class="row">{"".join(cards)}</div></section>'
    )


def render(run: RunResult, out_html_path: str) -> None:
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    parts = [
        "<!doctype html><html><head><meta charset='utf-8'>",
        "<title>Photo pipeline spike report</title><style>",
        "body{font-family:system-ui,sans-serif;margin:24px;background:#f6f6f7;color:#202223}",
        "h1{font-size:22px}h2{font-size:17px;margin-top:32px}.dims{color:#6d7175;font-weight:400;font-size:13px}",
        "table{border-collapse:collapse;margin:8px 0 16px}td,th{border:1px solid #d2d5d8;padding:6px 10px;font-size:13px}",
        ".thr td:first-child{font-family:ui-monospace,monospace}",
        ".row{display:flex;flex-wrap:wrap;gap:12px;margin:10px 0}",
        ".card{background:#fff;border:1px solid #d2d5d8;border-radius:8px;padding:8px;width:260px}",
        ".card img,.img{width:244px;height:244px;object-fit:contain;border-radius:4px;background:"
        "repeating-conic-gradient(#e3e5e7 0 25%,#fff 0 50%) 0 0/20px 20px}",
        ".missing{display:flex;align-items:center;justify-content:center;color:#8d9094}",
        ".card-title{font-size:12px;color:#6d7175;margin-bottom:6px}",
        ".chips{margin:8px 0 4px;display:flex;flex-wrap:wrap;gap:4px}",
        ".chip{font-size:11px;padding:2px 8px;border-radius:10px;color:#fff}",
        ".chip.pass{background:#15804d}.chip.fail{background:#b32d2d}",
        ".lat{font-size:11px;color:#6d7175}",
        "</style></head><body>",
        f"<h1>Photo pipeline spike report</h1>",
        f"<p>Generated {now} &middot; input: {_esc(run.input_dir)} &middot; "
        f"segmentation: {_esc(', '.join(run.seg_options))} &middot; "
        f"backgrounds: {_esc(', '.join(run.bg_models))}</p>",
        "<p><b>Rule:</b> product pixels always come from the original image; "
        "the image models only ever generate the background.</p>",
        "<h2>Summary</h2>", _seg_summary(run), _bg_summary(run),
        "<h2>Thresholds</h2>", _thresholds(run),
        "<h2>Per image</h2>",
        "".join(_image_section(img) for img in run.images),
        "</body></html>",
    ]
    with open(out_html_path, "w", encoding="utf-8") as f:
        f.write("".join(parts))


def dump_json(run: RunResult, out_json_path: str) -> None:
    with open(out_json_path, "w", encoding="utf-8") as f:
        json.dump(dataclasses.asdict(run), f, indent=1)
