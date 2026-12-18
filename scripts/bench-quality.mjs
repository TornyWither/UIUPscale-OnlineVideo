/*
 * Measures every upscaling mode against a known ground truth: a 1280×720
 * frame is downscaled to 960×540 and upscaled back, then compared with the
 * original (PSNR, SSIM, gradient energy). Run with `npm run bench:quality`.
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { findBrowser, serve } from '../test/lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = path.join(ROOT, 'test-output', 'quality-harness.js');
await mkdir(path.dirname(OUT), { recursive: true });
await build({
  entryPoints: [path.join(ROOT, 'test', 'quality-harness.js')],
  outfile: OUT,
  bundle: true,
  format: 'iife',
  target: ['chrome109'],
  loader: { '.glsl': 'text' },
  logLevel: 'warning',
});

const server = await serve(ROOT);
const browser = await chromium.launch({
  executablePath: findBrowser(),
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/test/fixtures/blank.html`);
  await page.addScriptTag({ path: OUT });
  const result = await page.evaluate(() => window.runQuality());
  console.log('source:', result.source, '| sharpness of the original:', result.truthGradient);
  console.table(
    Object.entries(result)
      .filter(([, value]) => typeof value === 'object')
      .map(([variant, value]) => ({
        variant,
        PSNR: value.psnr,
        SSIM: value.ssim,
        sharpness: value.gradient,
        'ms/frame': value.msPerFrame,
      })),
  );
} finally {
  await browser.close();
  server.server.close();
}
