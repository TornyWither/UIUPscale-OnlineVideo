/** Runs the quality harness in a real Chromium and prints the table. */
import { chromium } from 'playwright-core';
import { findBrowser, serve } from './lib.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const server = await serve(ROOT);
const base = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({
  executablePath: findBrowser(),
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const page = await browser.newPage();
await page.goto(`${base}/test/fixtures/blank.html`);
await page.addScriptTag({ path: path.join(ROOT, 'test-output/quality-harness.js') });
const result = await page.evaluate(() => window.runQuality());
console.log('source:', result.source, '| ground-truth sharpness:', result.truthGradient);
console.table(
  Object.entries(result)
    .filter(([k, v]) => typeof v === 'object')
    .map(([k, v]) => ({ variant: k, PSNR: v.psnr, SSIM: v.ssim, sharpness: v.gradient, 'ms/frame': v.msPerFrame })),
);
await browser.close();
server.server.close();
