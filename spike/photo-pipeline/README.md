# Photo pipeline spike (CLI, no UI)

Segments a product from its photo, places the **original product pixels** on a
model-generated background with a natural contact shadow, and verifies the
result. Compares 2 segmentation options x 2 background image models per image
and writes a side-by-side HTML report with pass/fail, latency and cost.

Hard rule honored by construction: product pixels are copied unchanged from
the original image through the segmentation alpha; image models only ever
generate the background. No pixel of the product is regenerated.

## Layout

    pipeline/            CLI + stages (segment, composite, checks, report)
    tests/               hermetic unit tests (no downloads, no models)
    assets/products/     input folder of product photos
    assets/backgrounds/  one subfolder per background model + manifest.json
    out/report.html      side-by-side report (open in a browser)
    out/results.json     raw structured results

## Setup

    uv venv .venv --python 3.13
    VIRTUAL_ENV=$PWD/.venv uv pip install -r requirements.txt
    mkdir -p /tmp/opencode/u2net-home
    curl -sL -o /tmp/opencode/u2net-home/u2net.onnx \
      https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net.onnx
    curl -sL -o /tmp/opencode/u2net-home/isnet-general-use.onnx \
      https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx

Weights can live anywhere; point `U2NET_HOME` at the folder. Segmentation runs
locally on CPU (onnxruntime), cost $0/image.

## Run

    U2NET_HOME=/tmp/opencode/u2net-home \
      .venv/bin/python -m pipeline.cli \
        --input assets/products --backgrounds assets/backgrounds --out out

Flags: `--seg u2net,isnet-general-use` (subset), `--bg model-a,model-b`
(defaults to all subfolders of `--backgrounds`).

Backgrounds are pre-generated per model (one image per product stem, matched by
filename) plus a `manifest.json` recording model id, probe latency and
per-image cost. Add your own background model by adding a subfolder; nothing in
the code knows specific model names.

## Tests

    .venv/bin/python -m pytest tests -q

23 hermetic tests: cutout/aspect/color/OCR check logic, pixel preservation,
shadow behavior, background cover-resize.

## Checks and thresholds (all surfaced in the report)

| Check | Rule | Threshold |
|---|---|---|
| Cutout completeness | mask area fraction, single dominant component | 2-90% area, largest component >= 50%; border-touch > 50% is a warning |
| OCR label match | normalized text similarity, original vs composite; backgrounds must not invent text | >= 0.90 similarity |
| Color difference | mean Lab dE over the eroded product core | <= 3.0 |
| Aspect ratio | composite aspect vs original | <= 0.5% relative difference |

## Known limits (spike scope)

- rembg itself is broken on Python 3.13 + numpy 2 (pymatting/numba chain), so
  segmentation calls onnxruntime directly with rembg's exact preprocessing
  (ImageNet mean/std; 320x320 for u2net, 1024x1024 for isnet; min-max stretch
  with the no-subject guard).
- Background generation latency in the manifests comes from a single timed
  probe per model, fired 2-way concurrent; it includes queue and notification
  overhead. Costs were not exposed by the provider catalog at spike time and
  show as "not exposed".
- Backgrounds are unconditioned on the product; the composite is a placement,
  not an edited photo of the product.
