/**
 * Segmentation: produces an alpha mask for a product photo. Only the mask is
 * derived here; the product's RGB pixels are always taken from the original.
 *
 * Models (local CPU inference, $0/image):
 *  - u2net (320x320, default; the spike showed 8/8 usable masks)
 *  - isnet-general-use (1024x1024; spike showed holes -> NOT recommended)
 *  - heuristic (border-color flood fill; dev/test fallback, lower quality)
 *
 * Weights are loaded from SEGMENT_MODEL_DIR / U2NET_HOME / ~/.u2net and are
 * never committed to the repo.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import sharp from "sharp";
import { rgbToLab } from "../import/images";

export type SegmentationModel = "u2net" | "isnet-general-use";

const MODELS: Record<SegmentationModel, { file: string; size: number }> = {
  u2net: { file: "u2net.onnx", size: 320 },
  "isnet-general-use": { file: "isnet-general-use.onnx", size: 1024 },
};

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const MIN_SUBJECT_PROBABILITY = 0.1;

export interface MaskResult {
  maskPng: Buffer;
  width: number;
  height: number;
}

export interface Segmenter {
  readonly id: string;
  segment(input: Buffer): Promise<MaskResult>;
}

export function modelDir(): string {
  return process.env.SEGMENT_MODEL_DIR || process.env.U2NET_HOME || path.join(os.homedir(), ".u2net");
}

// ------------------------------------------------------------------ ONNX

interface OrtSession {
  inputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array; dims: readonly number[] }>>;
}

interface OrtModule {
  InferenceSession: { create(path: string, options?: unknown): Promise<OrtSession> };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
}

export class OnnxSegmenter implements Segmenter {
  readonly id: SegmentationModel;
  private session: Promise<OrtSession> | null = null;
  private ort: Promise<OrtModule> | null = null;

  constructor(model: SegmentationModel) {
    this.id = model;
  }

  private getOrt(): Promise<OrtModule> {
    if (!this.ort) this.ort = import("onnxruntime-node") as unknown as Promise<OrtModule>;
    return this.ort;
  }

  private getSession(): Promise<OrtSession> {
    if (!this.session) {
      const file = path.join(modelDir(), MODELS[this.id].file);
      if (!fs.existsSync(file)) {
        return Promise.reject(
          new Error(
            `segmentation weights not found at ${file}; download ${MODELS[this.id].file} into ${modelDir()} ` +
              `(or set SEGMENT_MODEL_DIR), or set SEGMENT_MODEL=heuristic for local development`,
          ),
        );
      }
      this.session = this.getOrt().then((ort) => ort.InferenceSession.create(file, { executionProviders: ["cpu"] }));
    }
    return this.session;
  }

  async segment(input: Buffer): Promise<MaskResult> {
    const size = MODELS[this.id].size;
    const ort = await this.getOrt();
    const session = await this.getSession();

    const resized = await sharp(input).rotate().removeAlpha().resize(size, size, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
    const plane = size * size;
    const tensor = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++) {
        tensor[c * plane + i] = (resized[i * 3 + c] / 255 - MEAN[c]) / STD[c];
      }
    }
    const inputName = session.inputNames[0];
    const outputs = await session.run({ [inputName]: new ort.Tensor("float32", tensor, [1, 3, size, size]) });
    const first = outputs[Object.keys(outputs)[0]];
    const pred = first.data;

    // rembg's stretch_probabilities: min-max stretch, skipped when no subject
    let max = -Infinity;
    let min = Infinity;
    for (let i = 0; i < plane; i++) {
      if (pred[i] > max) max = pred[i];
      if (pred[i] < min) min = pred[i];
    }
    const noSubject = min >= 0 && max < MIN_SUBJECT_PROBABILITY;
    const range = max - min;
    const gray = Buffer.alloc(plane);
    for (let i = 0; i < plane; i++) {
      let v = pred[i];
      if (!noSubject && range > 0) v = (v - min) / range;
      v = Math.min(1, Math.max(0, v));
      gray[i] = Math.round(v * 255);
    }
    const maskPng = await sharp(gray, { raw: { width: size, height: size, channels: 1 } }).png().toBuffer();
    return { maskPng, width: size, height: size };
  }
}

// ------------------------------------------------------------------ heuristic

/**
 * Border-color flood fill. Background = pixels reachable from the image border
 * whose Lab color stays close to the border's median color. Good enough for
 * clean studio shots; not a replacement for the segmentation model.
 */
export class HeuristicSegmenter implements Segmenter {
  readonly id = "heuristic-v1";

  async segment(input: Buffer): Promise<MaskResult> {
    const maxSide = 384;
    const meta = await sharp(input).rotate().metadata();
    const scale = Math.min(1, maxSide / Math.max(meta.width ?? 1, meta.height ?? 1));
    const width = Math.max(1, Math.round((meta.width ?? 1) * scale));
    const height = Math.max(1, Math.round((meta.height ?? 1) * scale));
    const rgb = await sharp(input)
      .rotate()
      .removeAlpha()
      .resize(width, height, { fit: "fill" })
      .raw()
      .toBuffer();

    // median-ish border color from sampled border pixels
    const samples: Array<[number, number, number]> = [];
    const push = (x: number, y: number) => {
      const i = (y * width + x) * 3;
      samples.push([rgb[i], rgb[i + 1], rgb[i + 2]]);
    };
    for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 32))) {
      push(x, 0);
      push(x, height - 1);
    }
    for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 32))) {
      push(0, y);
      push(width - 1, y);
    }
    const mean = samples.reduce((a, s) => [a[0] + s[0], a[1] + s[1], a[2] + s[2]], [0, 0, 0]).map((v) => v / samples.length);
    const bgLab = rgbToLab([mean[0], mean[1], mean[2]]);

    const n = width * height;
    const bg = new Uint8Array(n);
    const queue = new Int32Array(n);
    let qh = 0;
    let qt = 0;
    const threshold = 14; // Lab dE: generous for soft shadows/gradients
    const tryPush = (p: number) => {
      if (bg[p]) return;
      const i = p * 3;
      const lab = rgbToLab([rgb[i], rgb[i + 1], rgb[i + 2]]);
      const d = Math.sqrt((lab[0] - bgLab[0]) ** 2 + (lab[1] - bgLab[1]) ** 2 + (lab[2] - bgLab[2]) ** 2);
      if (d <= threshold) {
        bg[p] = 1;
        queue[qt++] = p;
      }
    };
    for (let x = 0; x < width; x++) {
      tryPush(x);
      tryPush((height - 1) * width + x);
    }
    for (let y = 0; y < height; y++) {
      tryPush(y * width);
      tryPush(y * width + width - 1);
    }
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % width;
      const y = (p - x) / width;
      if (x > 0) tryPush(p - 1);
      if (x < width - 1) tryPush(p + 1);
      if (y > 0) tryPush(p - width);
      if (y < height - 1) tryPush(p + width);
    }

    const mask = Buffer.alloc(n);
    for (let p = 0; p < n; p++) mask[p] = bg[p] ? 0 : 255;
    const maskPng = await sharp(mask, { raw: { width, height, channels: 1 } }).blur(0.6).png().toBuffer();
    return { maskPng, width, height };
  }
}

// ------------------------------------------------------------------ factory

let instance: Segmenter | null = null;

export function getSegmenter(): Segmenter {
  if (!instance) {
    const model = process.env.SEGMENT_MODEL || "u2net";
    if (model === "heuristic") instance = new HeuristicSegmenter();
    else if (model === "u2net" || model === "isnet-general-use") instance = new OnnxSegmenter(model);
    else throw new Error(`unknown SEGMENT_MODEL "${model}" (expected u2net | isnet-general-use | heuristic)`);
  }
  return instance;
}

/** Test hook. */
export function setSegmenter(segmenter: Segmenter | null): void {
  instance = segmenter;
}
