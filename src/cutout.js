// "Make it pretty": cut the item out of its background and place it, centred, on a clean
// white square, like a shop photo. Runs locally with a small open segmentation model
// (U2-Net family, Apache-2.0) through onnxruntime; no external service and no API cost.
// The model file is not in the repository: scripts/get-model.js downloads it (Docker build).
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const MODEL_PATH = process.env.CUTOUT_MODEL || path.resolve("models/cutout.onnx");
const SIZE = 320; // model input
const OUT = 1400; // output square, px

export const cutoutAvailable = () => fs.existsSync(MODEL_PATH);

let sessionPromise;
async function session() {
  sessionPromise ??= (async () => {
    const ort = await import("onnxruntime-node");
    const s = await ort.InferenceSession.create(MODEL_PATH, { intraOpNumThreads: 2, interOpNumThreads: 1 });
    return { ort, s };
  })();
  return sessionPromise;
}

// One at a time: each run needs a few hundred MB of memory.
let queue = Promise.resolve();
export function makePretty(input) {
  const job = queue.then(() => run(input));
  queue = job.catch(() => {});
  return job;
}

async function run(input) {
  if (!cutoutAvailable()) throw Object.assign(new Error("Background removal is not installed on this server"), { status: 501 });
  const { ort, s } = await session();
  const base = sharp(input, { failOn: "none" }).rotate();
  const { data: full, info } = await base.clone().removeAlpha().raw().toBuffer({ resolveWithObject: true });

  // Model input: 320x320 RGB, scaled by the max value, ImageNet mean/std, NCHW.
  const small = await base.clone().removeAlpha().resize(SIZE, SIZE, { fit: "fill" }).raw().toBuffer();
  let max = 1;
  for (let i = 0; i < small.length; i++) if (small[i] > max) max = small[i];
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  const plane = SIZE * SIZE;
  const chw = new Float32Array(3 * plane);
  for (let p = 0; p < plane; p++) for (let c = 0; c < 3; c++) chw[c * plane + p] = (small[p * 3 + c] / max - mean[c]) / std[c];
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", chw, [1, 3, SIZE, SIZE]) });
  const pred = out[s.outputNames[0]].data;

  // Mask: stretch to 0..255, then sharpen the edge a little so there is no grey halo.
  let lo = Infinity, hi = -Infinity;
  for (let p = 0; p < plane; p++) { if (pred[p] < lo) lo = pred[p]; if (pred[p] > hi) hi = pred[p]; }
  const mask = Buffer.alloc(plane);
  let covered = 0;
  for (let p = 0; p < plane; p++) {
    const v = (pred[p] - lo) / (hi - lo || 1);
    mask[p] = Math.round(255 * Math.min(1, Math.max(0, (v - 0.15) / 0.7)));
    if (v > 0.5) covered++;
  }
  // Nothing found (or everything): the result would be useless, so say so.
  const share = covered / plane;
  if (share < 0.02 || share > 0.97) throw Object.assign(new Error("Could not tell the item from the background in this photo"), { status: 422 });

  const alpha = await sharp(mask, { raw: { width: SIZE, height: SIZE, channels: 1 } })
    .resize(info.width, info.height, { fit: "fill", kernel: "cubic" }).blur(0.6).toColourspace("b-w").extractChannel(0).raw().toBuffer();
  const rgba = Buffer.alloc(info.width * info.height * 4);
  for (let p = 0, n = info.width * info.height; p < n; p++) {
    rgba[p * 4] = full[p * 3]; rgba[p * 4 + 1] = full[p * 3 + 1]; rgba[p * 4 + 2] = full[p * 3 + 2]; rgba[p * 4 + 3] = alpha[p];
  }
  // Crop to the item, add a margin, centre on white.
  const cut = await sharp(rgba, { raw: { width: info.width, height: info.height, channels: 4 } })
    .trim({ threshold: 12 }).png().toBuffer();
  const inner = Math.round(OUT * 0.86);
  const item = await sharp(cut).resize(inner, inner, { fit: "inside", withoutEnlargement: false }).png().toBuffer();
  return sharp({ create: { width: OUT, height: OUT, channels: 3, background: "#ffffff" } })
    .composite([{ input: item, gravity: "centre" }])
    .jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}
