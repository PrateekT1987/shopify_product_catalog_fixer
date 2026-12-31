"""Segmentation options. Each returns a uint8 mask (0-255) the size of the input.

Both options are local ONNX inference on CPU (cost $0/image):
  - u2net             (320x320 input; classic salient-object model)
  - isnet-general-use (1024x1024 input; DIS-based, generally better on products)

Preprocessing mirrors rembg's sessions exactly: LANCZOS resize, ImageNet
mean/std normalization, first output channel, min-max stretch (skipped when the
model finds no subject: max probability < 0.1 and min >= 0).

The mask is the only thing taken from segmentation; product RGB pixels always
come from the original image (never regenerated).
"""
from __future__ import annotations

import os
import time

import numpy as np
import onnxruntime as ort
from PIL import Image

_MEAN = (0.485, 0.456, 0.406)
_STD = (0.229, 0.224, 0.225)
_MIN_SUBJECT_PROBABILITY = 0.1

MODELS = {
    "u2net": {"file": "u2net.onnx", "size": (320, 320)},
    "isnet-general-use": {"file": "isnet-general-use.onnx", "size": (1024, 1024)},
}
SUPPORTED = tuple(MODELS)

_sessions: dict[str, ort.InferenceSession] = {}


def model_dir() -> str:
    return os.environ.get("U2NET_HOME", os.path.expanduser("~/.u2net"))


def model_path(model_name: str) -> str:
    return os.path.join(model_dir(), MODELS[model_name]["file"])


def _session(model_name: str) -> ort.InferenceSession:
    if model_name not in _sessions:
        path = model_path(model_name)
        if not os.path.exists(path):
            raise FileNotFoundError(
                f"model weights not found at {path}; set U2NET_HOME or download "
                "u2net.onnx / isnet-general-use.onnx (see README)"
            )
        _sessions[model_name] = ort.InferenceSession(
            path, providers=["CPUExecutionProvider"]
        )
    return _sessions[model_name]


def _normalize(img: Image.Image, size: tuple[int, int], input_name: str) -> dict:
    im = img.convert("RGB").resize(size, Image.Resampling.LANCZOS)
    arr = np.asarray(im).astype(np.float32) / 255.0
    arr = (arr - np.array(_MEAN, dtype=np.float32)) / np.array(_STD, dtype=np.float32)
    tensor = np.ascontiguousarray(arr.transpose(2, 0, 1)[None])
    return {input_name: tensor}


def _stretch(pred: np.ndarray) -> np.ndarray:
    """rembg's stretch_probabilities: min-max unless no subject was found."""
    ma, mi = float(np.max(pred)), float(np.min(pred))
    if mi >= 0 and ma < _MIN_SUBJECT_PROBABILITY:
        return pred
    if ma == mi:
        return np.clip(pred, 0, 1)
    return (pred - mi) / (ma - mi)


def segment(rgb: Image.Image, model_name: str) -> tuple[Image.Image, float]:
    """Return (mask as L-mode PIL image, latency_seconds)."""
    if model_name not in MODELS:
        raise ValueError(f"unknown segmentation model {model_name!r}; supported: {SUPPORTED}")
    sess = _session(model_name)
    size = MODELS[model_name]["size"]
    input_name = sess.get_inputs()[0].name

    t0 = time.perf_counter()
    ort_outs = sess.run(None, _normalize(rgb, size, input_name))
    pred = np.asarray(ort_outs[0])[:, 0, :, :]
    pred = _stretch(pred)
    latency = time.perf_counter() - t0

    pred = np.squeeze(pred)
    mask = Image.fromarray((np.clip(pred, 0, 1) * 255).astype("uint8"), mode="L")
    return mask.resize(rgb.size, Image.Resampling.LANCZOS), latency


def cutout_rgba(rgb: Image.Image, mask: Image.Image) -> Image.Image:
    """Original product pixels with the segmentation alpha applied."""
    out = rgb.convert("RGBA")
    out.putalpha(mask)
    return out
