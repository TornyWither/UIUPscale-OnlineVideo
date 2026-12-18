import { chromium } from 'playwright-core';
import { findBrowser, serve } from './lib.mjs';
const ROOT = process.cwd();
const server = await serve(ROOT);
const ctx = await chromium.launchPersistentContext(`/tmp/lite-tabs-${Date.now()}`, {
  executablePath: findBrowser(), headless: true, viewport: { width: 1440, height: 1000 },
  args: [`--disable-extensions-except=${ROOT}/dist`, `--load-extension=${ROOT}/dist`,
    '--enable-unsafe-extension-debugging', '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run'],
});
const cdp = await ctx.browser().newBrowserCDPSession();
const { extensions } = await cdp.send('Extensions.getExtensions');
const ext = extensions.find((e) => e.name === 'Lite Upscale');
const control = await ctx.newPage();
await control.goto(`chrome-extension://${ext.id}/popup.html`);

// Tab A with a video, auto mode off: the user clicks the toggle.
const a = await ctx.newPage();
await a.goto(`http://127.0.0.1:${server.port}/test/fixtures/player.html?controls=1&w=1280&h=720`);
await a.waitForFunction(() => window.__video && window.__video.readyState >= 2, undefined, { timeout: 15000 });
await a.evaluate(() => window.__video.play());
await a.waitForTimeout(1500);
await control.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
});
// Enable on tab A through its own content script.
const enable = await control.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const target = tabs.find((t) => (t.url || '').includes('player.html'));
  if (!target) return 'no tab';
  window.__targetId = target.id;
  await chrome.scripting.executeScript({ target: { tabId: target.id, allFrames: true }, files: ['content.js'] });
  return chrome.tabs.sendMessage(target.id, { type: 'LITE_UPSCALE_SET_ENABLED', enabled: true, settings: { mode: 'fsr', sharpness: 85 } });
});
console.log('enable:', JSON.stringify(enable).slice(0, 160));

const state = async (label) => {
  const s = await control.evaluate(async () => {
    const status = await chrome.tabs.sendMessage(window.__targetId, { type: 'LITE_UPSCALE_STATUS' });
    return { enabled: status.enabled, active: status.active, reason: status.reason, error: status.error?.code ?? null };
  }).catch((e) => ({ err: e.message.slice(0, 80) }));
  const overlay = await a.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))).catch(() => null);
  console.log(label, JSON.stringify(s), 'overlay:', overlay);
};
await state('before switch');
const b = await ctx.newPage();
await b.goto('about:blank');
await b.bringToFront();
await new Promise((r) => setTimeout(r, 1500));
await state('background 1.5s');
await new Promise((r) => setTimeout(r, 6000));
await state('background 7.5s');
await a.bringToFront();
await new Promise((r) => setTimeout(r, 2500));
await state('back to front');
await ctx.close(); server.server.close();
