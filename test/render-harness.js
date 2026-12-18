import { Upscaler } from '../src/core/upscaler.js';

/**
 * A small browser-side harness that renders a four-colour test pattern
 * through every upscaling mode. It is bundled by the test runner and is not
 * part of the shipped extension.
 */
function makePattern(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const halfW = width / 2;
  const halfH = height / 2;
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, halfW, halfH);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(halfW, 0, width - halfW, halfH);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(0, halfH, halfW, height - halfH);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(halfW, halfH, width - halfW, height - halfH);
  return canvas;
}

window.runRenderTest = () => {
  const source = makePattern(320, 180);
  const output = document.createElement('canvas');
  output.width = 640;
  output.height = 360;
  const upscaler = new Upscaler(output);
  const gl = upscaler.gl;
  const pixel = new Uint8Array(4);
  const results = {};

  const sample = (x, y) => {
    gl.readPixels(x, output.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return [pixel[0], pixel[1], pixel[2], pixel[3]];
  };

  for (const mode of ['fsr', 'bicubic', 'bilinear']) {
    for (const sharpness of [0, 85]) {
      upscaler.render(source, source.width, source.height, { mode, sharpness, denoise: true });
      gl.finish();
      results[`${mode}-${sharpness}`] = {
        topLeft: sample(160, 90),
        topRight: sample(480, 90),
        bottomLeft: sample(160, 270),
        bottomRight: sample(480, 270),
        center: sample(320, 180),
        error: gl.getError(),
      };
    }
  }

  let animeSupported = false;
  try {
    animeSupported = upscaler.supportsAnime4k;
    upscaler.render(source, source.width, source.height, { mode: 'anime', sharpness: 85, denoise: true });
    gl.finish();
    results.anime = {
      topLeft: sample(160, 90),
      topRight: sample(480, 90),
      bottomLeft: sample(160, 270),
      bottomRight: sample(480, 270),
      center: sample(320, 180),
      error: gl.getError(),
    };
  } catch (error) {
    results.anime = { error: gl.getError(), thrown: String(error) };
  }

  const glError = gl.getError();
  upscaler.dispose();
  return {
    glError,
    animeSupported,
    results,
  };
};
