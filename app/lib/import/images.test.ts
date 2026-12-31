import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { cornerMeanRgb, rgbToLab, thumbnailUrl } from "./images";

describe("thumbnailUrl", () => {
  it("appends width param to a bare URL", () => {
    expect(thumbnailUrl("https://cdn.example/a.jpg")).toBe("https://cdn.example/a.jpg?width=64");
  });
  it("joins with & when params already exist", () => {
    expect(thumbnailUrl("https://cdn.example/a.jpg?v=123")).toBe("https://cdn.example/a.jpg?v=123&width=64");
  });
});

describe("rgbToLab", () => {
  it("maps pure white to L=100", () => {
    const [l, a, b] = rgbToLab([255, 255, 255]);
    expect(l).toBeCloseTo(100, 1);
    expect(a).toBeCloseTo(0, 1);
    expect(b).toBeCloseTo(0, 1);
  });
  it("maps pure black to L=0", () => {
    const [l] = rgbToLab([0, 0, 0]);
    expect(l).toBeCloseTo(0, 1);
  });
  it("keeps saturated red in the positive a range", () => {
    const [, a] = rgbToLab([220, 20, 20]);
    expect(a).toBeGreaterThan(20);
  });
});

describe("cornerMeanRgb (via real decoded buffers)", () => {
  it("returns the white background of a plain image", async () => {
    const { data, info } = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const [r, g, b] = cornerMeanRgb(data, info.width, info.height);
    expect(r).toBeCloseTo(255, 0);
    expect(g).toBeCloseTo(255, 0);
    expect(b).toBeCloseTo(255, 0);
  });

  it("detects a dark corner against a light center", async () => {
    // light gray image with a black square in the top-left corner
    const svg = Buffer.from(
      `<svg width="64" height="64"><rect width="64" height="64" fill="#e8e8e8"/>` +
      `<rect width="16" height="16" fill="#000"/></svg>`,
    );
    const { data, info } = await sharp(svg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const [r] = cornerMeanRgb(data, info.width, info.height);
    expect(r).toBeLessThan(180); // dragged down by the black corner
    expect(r).toBeGreaterThan(60); // but not fully black (3 corners are light)
  });
});
