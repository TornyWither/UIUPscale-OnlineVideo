import { Upscaler } from '../src/core/upscaler.js';

/**
 * Measures each mode against a known ground truth: a 1280×720 frame is
 * downscaled to 960×540 and upscaled back, then compared to the original.
 */
async function grabFrame() {
  const video = document.createElement('video');
  video.src = '/test/fixtures/flower.mp4';
  video.muted = true;
  video.preload = 'auto';
  await new Promise((resolve, reject) => {
    video.onloadeddata = resolve;
    video.onerror = () => reject(new Error('video failed'));
  });
  video.currentTime = 2.5;
  await new Promise((resolve) => {
    video.onseeked = resolve;
    setTimeout(resolve, 2000);
  });
  return video;
}

function draw(video, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, w, h);
  return canvas;
}

function psnr(a, b) {
  let se = 0;
  const n = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = a[i + c] - b[i + c];
      se += d * d;
    }
  }
  const mse = se / (n * 3);
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

function ssim(a, b, w, h) {
  const n = w * h;
  const ga = new Float32Array(n);
  const gb = new Float32Array(n);
  let ma = 0;
  let mb = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    ga[i] = 0.299 * a[p] + 0.587 * a[p + 1] + 0.114 * a[p + 2];
    gb[i] = 0.299 * b[p] + 0.587 * b[p + 1] + 0.114 * b[p + 2];
    ma += ga[i];
    mb += gb[i];
  }
  ma /= n; mb /= n;
  let va = 0, vb = 0, cov = 0;
  for (let i = 0; i < n; i++) {
    const da = ga[i] - ma;
    const db = gb[i] - mb;
    va += da * da; vb += db * db; cov += da * db;
  }
  va /= n; vb /= n; cov /= n;
  const C1 = 6.5025, C2 = 58.5225;
  return ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
}

/** Gradient energy: a proxy for perceived sharpness (higher is crisper). */
function sharpnessUnused(data, w, h) {
  let sum = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      const gx = data[i] - data[i + 4];
      const gy = data[i] - data[i + w * 4];
      sum += Math.abs(gx) + Math.abs(gy);
    }
  }
  return sum / (w * h);
}

const gradientEnergy = (data, w, h) => {
  let sum = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      sum += Math.abs(data[i] - data[i + 4]) + Math.abs(data[i] - data[i + w * 4]);
    }
  }
  return sum / (w * h);
};

window.runQuality = async () => {
  const video = await grabFrame();
  const W = 1280, H = 720, SW = 960, SH = 540;
  const truthCanvas = draw(video, W, H);
  const truth = truthCanvas.getContext('2d').getImageData(0, 0, W, H).data;
  const source = draw(video, SW, SH);

  const out = { source: `${SW}x${SH} -> ${W}x${H}` };
  for (const mode of ['fsr', 'bicubic', 'anime', 'neural', 'neural-plus']) {
    for (const sharpness of [0, 85]) {
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      let upscaler;
      try {
        upscaler = new Upscaler(canvas);
      } catch (e) {
        out[`${mode}-${sharpness}`] = { error: String(e) };
        break;
      }
      const t0 = performance.now();
      // Warm the pipeline up (compilation happens over frames).
      for (let i = 0; i < 40; i++) {
        upscaler.render(source, SW, SH, { mode, sharpness, denoise: true });
      }
      upscaler.gl.finish();
      const ms = (performance.now() - t0) / 40;
      const data = upscaler.gl && (() => {
        const gl = upscaler.gl;
        const pixels = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        // readPixels is bottom-up; flip to match the canvas.
        const flipped = new Uint8ClampedArray(W * H * 4);
        for (let y = 0; y < H; y++) {
          flipped.set(pixels.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
        }
        return flipped;
      })();
      out[`${mode}-${sharpness}`] = {
        mode,
        sharpness,
        psnr: Number(psnr(data, truth).toFixed(2)),
        ssim: Number(ssim(data, truth, W, H).toFixed(4)),
        gradient: Number(gradientEnergy(data, W, H).toFixed(2)),
        msPerFrame: Number(ms.toFixed(2)),
      };
      upscaler.dispose();
    }
  }
  out.truthGradient = Number(gradientEnergy(truth, W, H).toFixed(2));
  return out;
};
