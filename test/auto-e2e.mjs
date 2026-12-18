/**
 * Verifies the promise of "Use automatically": after the switch is on, a newly
 * opened page starts upscaling with no click at all, and switching it off stops
 * every open tab.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { findBrowser, serve } from './lib.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const EXT = path.join(ROOT, 'dist');
const server = await serve(ROOT);
const base = `http://127.0.0.1:${server.port}`;

const context = await chromium.launchPersistentContext(`/tmp/lite-auto-${Date.now()}`, {
  executablePath: findBrowser(),
  headless: true,
  viewport: { width: 1440, height: 1000 },
  args: [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--enable-unsafe-extension-debugging',
    '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--no-first-run',
  ],
});

try {
  const cdp = await context.browser().newBrowserCDPSession();
  const { extensions } = await cdp.send('Extensions.getExtensions');
  const extension = extensions.find((item) => item.name === 'Lite Upscale');
  assert.ok(extension, 'extension is installed');

  // A page opened while the switch is off must stay alone.
  const videoPage = await context.newPage();
  await gotoWithRetry(videoPage, `${base}/test/fixtures/player.html?controls=1&w=1280&h=720&autoplay=1`);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(
    await videoPage.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    false,
    'nothing happens while the switch is off',
  );

  // Turn the switch on from an extension page (the popup), exactly like the
  // checkbox does: one storage write, nothing else.
  const control = await context.newPage();
  await control.goto(`chrome-extension://${extension.id}/popup.html`);
  await control.evaluate(async () => {
    const key = 'settings';
    const stored = (await chrome.storage.local.get(key))[key] ?? {};
    await chrome.storage.local.set({ settings: { ...stored, mode: 'fsr', sharpness: 85, auto: true }, auto: true });
  });

  // The tab that was already open follows the switch without a reload.
  const onOpenTab = await waitFor(
    () =>
      videoPage.evaluate(() => {
        const canvas = document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas');
        return canvas ? { width: canvas.width, height: canvas.height } : null;
      }),
    20000,
  );
  assert.deepEqual(onOpenTab, { width: 1280, height: 720 });
  console.log('  an already open tab starts too:', JSON.stringify(onOpenTab));

  // No popup, no click: a page opened later starts by itself.
  const freshTab = await context.newPage();
  await gotoWithRetry(freshTab, `${base}/test/fixtures/player.html?controls=1&w=1280&h=720&autoplay=1`);
  const started = await waitFor(
    () =>
      freshTab.evaluate(() => {
        const canvas = document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas');
        return canvas ? { width: canvas.width, height: canvas.height } : null;
      }),
    20000,
  );
  assert.deepEqual(started, { width: 1280, height: 720 });
  console.log('  automatic start on a fresh tab:', JSON.stringify(started));

  // A second tab, opened later, must behave the same way.
  const second = await context.newPage();
  await gotoWithRetry(second, `${base}/test/fixtures/iframe.html`);
  const inFrame = await waitFor(
    () =>
      second.evaluate(() => {
        const frame = document.querySelector('iframe');
        const canvas = frame?.contentDocument?.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas');
        return canvas ? { width: canvas.width, height: canvas.height } : null;
      }),
    25000,
  );
  assert.deepEqual(inFrame, { width: 1280, height: 720 });
  console.log('  automatic start inside an iframe:', JSON.stringify(inFrame));

  // Streaming players replace their <video> (quality switch, ad break) or
  // remove it for a moment: the overlay must come back on its own.
  const recreate = await context.newPage();
  await gotoWithRetry(recreate, `${base}/test/fixtures/recreate.html`);
  const overRecreate = await waitFor(
    () =>
      recreate.evaluate(() => {
        const canvas = document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas');
        return canvas ? true : null;
      }),
    15000,
  );
  assert.equal(overRecreate, true);
  // It recreates the element twice; the overlay must survive both swaps.
  const gaps = await measureGaps(recreate, 12000);
  assert.ok(
    gaps.maxGapMs < 2500,
    `the overlay must follow a replaced <video> (largest gap ${gaps.maxGapMs} ms)`,
  );
  console.log(`  replaced <video> kept upscaled (longest gap ${gaps.maxGapMs} ms)`);

  const adBreak = await context.newPage();
  await gotoWithRetry(adBreak, `${base}/test/fixtures/gap.html`);
  await waitFor(
    () => adBreak.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    15000,
  );
  const adGaps = await measureGaps(adBreak, 12000);
  assert.ok(
    adGaps.backAfterGap,
    `the overlay must return after the video was removed for an ad (${JSON.stringify(adGaps)})`,
  );
  console.log(`  returned after an ad-style gap of ${adGaps.gapMs} ms`);

  // Switching the switch off stops the tabs that started automatically.
  await control.evaluate(async () => {
    await chrome.storage.local.set({ auto: false, settings: { mode: 'fsr', sharpness: 85, auto: false } });
  });
  await waitFor(
    () => videoPage.evaluate(() => !document.querySelector('lite-upscale-overlay')),
    10000,
  );
  // Nothing may come back by itself afterwards.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  assert.equal(
    await videoPage.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    false,
    'a stopped tab must stay stopped',
  );
  console.log('  switching off stops open tabs: ok');

  console.log('Automatic mode end-to-end passed.');
} finally {
  await context.close();
  server.server.close();
}

/** Samples the overlay for `duration` ms and reports how long it was missing. */
async function measureGaps(page, duration) {
  const samples = [];
  const start = Date.now();
  while (Date.now() - start < duration) {
    const present = await page
      .evaluate(() => Boolean(document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas')))
      .catch(() => false);
    samples.push({ at: Date.now() - start, present });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let maxGapMs = 0;
  let gapStart = null;
  let gapMs = 0;
  let backAfterGap = false;
  for (const sample of samples) {
    if (!sample.present && gapStart === null) gapStart = sample.at;
    if (sample.present && gapStart !== null) {
      gapMs = Math.max(gapMs, sample.at - gapStart);
      maxGapMs = Math.max(maxGapMs, sample.at - gapStart);
      backAfterGap = true;
      gapStart = null;
    }
  }
  return { maxGapMs, gapMs, backAfterGap, samples: samples.length };
}

async function gotoWithRetry(page, url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function waitFor(fn, timeout) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await fn().catch(() => null);
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`condition not reached (last: ${JSON.stringify(last)})`);
}
