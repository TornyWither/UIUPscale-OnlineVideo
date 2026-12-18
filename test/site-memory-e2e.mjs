/**
 * "The video disappeared, but I did not turn the extension off."
 *
 * Covers the two promises of the per-site memory:
 *   - a page that loses its <video> (background tab, ad, player rebuild) keeps
 *     the switch on and brings the upscale back by itself;
 *   - the choice survives a reload of the same site.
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

const context = await chromium.launchPersistentContext(`/tmp/lite-sites-${Date.now()}`, {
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

  const control = await context.newPage();
  await control.goto(`chrome-extension://${extension.id}/popup.html`);

  const page = await context.newPage();
  await page.goto(`${base}/test/fixtures/player.html?controls=1&w=1280&h=720`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(() => window.__video && window.__video.readyState >= 2, undefined, {
    timeout: 20000,
  });
  await page.evaluate(() => window.__video.play());

  await control.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const target = tabs.find((tab) => (tab.url || '').includes('player.html'));
    window.__tabId = target.id;
    await chrome.scripting.executeScript({
      target: { tabId: target.id, allFrames: true },
      files: ['content.js'],
    });
    return chrome.tabs.sendMessage(target.id, {
      type: 'LITE_UPSCALE_SET_ENABLED',
      enabled: true,
      settings: { mode: 'fsr', sharpness: 85 },
    });
  });
  await waitFor(() => overlay(page), 15000, 'the upscale starts');
  console.log('  enabled on the site: ok');

  // The site throws the player away, like a background tab or an ad break.
  // The switch must stay on instead of looking "off".
  await page.evaluate(() => {
    window.__saved = window.__video.parentElement;
    window.__video.remove();
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const during = await statusOf(control);
  assert.equal(during.enabled, true, 'the switch must stay on while the video is gone');
  console.log(`  video gone: still enabled, active=${during.active}, reason="${during.error?.code ?? during.reason}"`);

  // It comes back by itself — either at once, or after the browser reloads the
  // tab (which is exactly what happens to a background page).
  const stillDetached = await page.evaluate(() => Boolean(window.__saved && !window.__video.isConnected));
  if (stillDetached) {
    await page.evaluate(() => {
      window.__saved.replaceChildren(window.__video);
      window.__video.play().catch(() => {});
    });
  }
  await waitFor(() => overlay(page), 20000, 'the upscale returns by itself');
  console.log('  video back: upscale returned without a click');

  // The choice survives a reload of the same site.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__video && window.__video.readyState >= 2, undefined, {
    timeout: 20000,
  });
  await page.evaluate(() => window.__video.play());
  await waitFor(() => overlay(page), 15000, 'a remembered site starts by itself after a reload');
  console.log('  reload: remembered and started again');

  // Turning it off forgets the site, so the next load stays quiet.
  await control.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const target = tabs.find((tab) => (tab.url || '').includes('player.html'));
    return chrome.tabs.sendMessage(target.id, {
      type: 'LITE_UPSCALE_SET_ENABLED',
      enabled: false,
      settings: { mode: 'fsr', sharpness: 85 },
    });
  });
  await waitFor(async () => !(await overlay(page)), 8000, 'turning it off removes the overlay');
  await waitFor(async () => !(await overlay(page)), 4000, 'and it stays off');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__video && window.__video.readyState >= 2, undefined, {
    timeout: 20000,
  });
  await page.evaluate(() => window.__video.play());
  await new Promise((resolve) => setTimeout(resolve, 4000));
  assert.equal(await overlay(page), false, 'a forgotten site must not start again');
  console.log('  turning off forgets the site: ok');

  console.log('Per-site memory end-to-end passed.');
} finally {
  await context.close();
  server.server.close();
}

function overlay(page) {
  return page.evaluate(() =>
    Boolean(document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas')),
  );
}

async function statusOf(control) {
  return control.evaluate(async () => {
    const status = await chrome.tabs.sendMessage(window.__tabId, { type: 'LITE_UPSCALE_STATUS' });
    return { enabled: status.enabled, active: status.active, reason: status.reason, error: status.error };
  });
}

async function waitFor(fn, timeout, message) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await fn().catch(() => null);
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${message} (timed out after ${timeout} ms)`);
}
