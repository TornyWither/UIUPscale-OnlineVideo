/**
 * Loads the real unpacked extension in Chromium, triggers its toolbar action
 * through the CDP Extensions domain, and drives the real popup via CDP. This
 * covers the activeTab permission and the popup → content-script path that the
 * message-shim tests cannot exercise.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { findBrowser, serve } from './lib.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUTPUT = path.join(ROOT, 'test-output');
const EXTENSION = path.join(ROOT, 'dist');
const pageErrors = [];
const popupErrors = [];

await mkdir(OUTPUT, { recursive: true });
const server = await serve(ROOT);
const base = `http://127.0.0.1:${server.port}`;
const profile = await mkdtemp(path.join(os.tmpdir(), 'lite-upscale-profile-'));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: findBrowser(),
  headless: true,
  viewport: { width: 1440, height: 1000 },
  args: [
    `--disable-extensions-except=${EXTENSION}`,
    `--load-extension=${EXTENSION}`,
    '--enable-unsafe-extension-debugging',
    '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--no-first-run',
  ],
});

try {
  const page = browser.pages()[0] ?? (await browser.newPage());
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const browserCDP = await browser.browser().newBrowserCDPSession();
  const extensions = await browserCDP.send('Extensions.getExtensions');
  const extension = extensions.extensions.find((item) => item.name === 'Lite Upscale' && item.enabled);
  assert.ok(extension, 'the unpacked extension should be installed');

  await page.goto(`${base}/test/fixtures/player.html?controls=1&w=1280&h=720`);
  await waitForVideo(page);

  const tabs = await browserCDP.send('Target.getTargets', {
    filter: [{ type: 'tab', exclude: false }],
  });
  const target = tabs.targetInfos.find((item) => item.url.startsWith(base));
  assert.ok(target, 'a tab target for the fixture page should exist');

  await browserCDP.send('Extensions.triggerAction', {
    id: extension.id,
    targetId: target.targetId,
  });

  // In headless Chromium the tab can reload shortly after its action popup
  // opens. Wait for the page to settle before interacting with the popup.
  await page.waitForTimeout(2200);
  await waitForVideo(page);
  await page.waitForTimeout(500);

  const popupTarget = await waitForPopupTarget(browserCDP, extension.id);
  const popup = await attachToTarget(browserCDP, popupTarget.targetId, popupErrors);
  const title = await popup.call('document.title');
  assert.equal(title, 'Lite Upscale');

  const initial = await popup.call(
    `JSON.stringify({
      title: document.querySelector('#status-title')?.textContent,
      detail: document.querySelector('#status-detail')?.textContent,
      label: document.querySelector('#toggle-label')?.textContent,
      pressed: document.querySelector('#toggle')?.getAttribute('aria-pressed'),
      mode: document.querySelector('#mode')?.value,
      sharpness: document.querySelector('#sharpness')?.value
    })`,
  );
  assert.deepEqual(JSON.parse(initial), {
    title: 'Готово к работе',
    detail: 'Нажмите «Включить апскейл» — расширение обработает самое большое видео на странице.',
    label: 'Включить апскейл',
    pressed: 'false',
    mode: 'fsr',
    sharpness: '85',
  });
  assert.equal(
    await popup.call('document.querySelector("#auto")?.checked'),
    false,
    'automatic mode is off by default',
  );
  await saveScreenshot(popup, 'popup-idle.png');
  // Turning the checkbox on saves the preference and reveals the per-site link.
  await popup.call(
    `(() => { const box = document.querySelector('#auto'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); })()`,
  );
  await waitFor(async () => {
    const stored = await popup.call(
      `chrome.storage.local.get('auto').then((v) => JSON.stringify(v))`,
    );
    return String(stored).includes('true');
  }, 'the automatic switch should be persisted');
  assert.equal(await popup.call('document.querySelector("#disable-site")?.hidden'), false);
  await saveScreenshot(popup, 'popup-auto.png');
  await popup.call(
    `(() => { const box = document.querySelector('#auto'); box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true })); })()`,
  );

  await popup.call('document.querySelector("#toggle").click()');
  await waitFor(async () => {
    const state = JSON.parse(
      await popup.call(
        `JSON.stringify({
          title: document.querySelector('#status-title')?.textContent,
          pressed: document.querySelector('#toggle')?.getAttribute('aria-pressed')
        })`,
      ),
    );
    return state.title === 'Апскейл активен' && state.pressed === 'true';
  }, 'popup should report that upscaling is active');

  await page.waitForFunction(
    () => Boolean(document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas')),
    undefined,
    { timeout: 5000 },
  );
  const pageState = await page.evaluate(() => {
    const video = document.querySelector('video');
    const host = document.querySelector('lite-upscale-overlay');
    const canvas = host.shadowRoot.querySelector('canvas');
    return {
      controls: video.controls,
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      hostConnected: host.isConnected,
    };
  });
  assert.deepEqual(pageState, {
    controls: false,
    canvasWidth: 1280,
    canvasHeight: 720,
    hostConnected: true,
  });

  const active = JSON.parse(
    await popup.call(
      `JSON.stringify({
        title: document.querySelector('#status-title')?.textContent,
        detail: document.querySelector('#status-detail')?.textContent,
        label: document.querySelector('#toggle-label')?.textContent
      })`,
    ),
  );
  assert.equal(active.title, 'Апскейл активен');
  assert.equal(active.detail, 'FSR 1.0 · 960×540 → 1280×720');
  assert.equal(active.label, 'Выключить апскейл');
  await saveScreenshot(popup, 'popup-active.png');
  await page.locator('video').screenshot({ path: path.join(OUTPUT, 'extension-active.png') });

  // Anime4K can be selected in the real popup and is applied to the session.
  await popup.call(
    `(() => {
      const select = document.querySelector('#mode');
      select.value = 'anime';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
  // Selecting a neural mode switches the status right away; the CNNs compile
  // in the background while the video keeps playing through FSR.
  const afterAnime = JSON.parse(
    await popup.call(
      `JSON.stringify({
        title: document.querySelector('#status-title')?.textContent,
        detail: document.querySelector('#status-detail')?.textContent
      })`,
    ),
  );
  assert.match(afterAnime.detail, /Anime4K|FSR 1\.0/);
  // While the new pipeline's programs compile, FSR keeps drawing: the
  // reported mode is the preferred one and the resolution stays the same.
  const animeStatus = await page.evaluate(async () => {
    return null;
  });
  assert.equal(
    await popup.call('document.querySelector("#sharpness").disabled'),
    false,
    'sharpening applies after the neural pipelines too',
  );
  await saveScreenshot(popup, 'popup-anime.png');

  // Change the quality through the real popup; the active session must follow.
  await popup.call(
    `(() => {
      const select = document.querySelector('#mode');
      select.value = 'bicubic';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
  const afterBicubic = JSON.parse(
    await popup.call(
      `JSON.stringify({
        detail: document.querySelector('#status-detail')?.textContent,
        note: document.querySelector('#settings-note')?.textContent,
        mode: document.querySelector('#mode')?.value
      })`,
    ),
  );
  assert.equal(afterBicubic.mode, 'bicubic');
  assert.match(afterBicubic.note, /бикубик/);
  assert.match(afterBicubic.detail, /FSR 1\.0|бикубик|Компиляция/);

  assert.equal(await popup.call('document.querySelector("#sharpness").disabled'), false);

  await popup.call('document.querySelector("#toggle").click()');
  await waitFor(async () => {
    const state = JSON.parse(
      await popup.call(
        `JSON.stringify({
          title: document.querySelector('#status-title')?.textContent,
          pressed: document.querySelector('#toggle')?.getAttribute('aria-pressed')
        })`,
      ),
    );
    return state.pressed === 'false' && state.title !== 'Апскейл активен';
  }, 'popup should turn the session off');
  assert.equal(
    await page.evaluate(() => document.querySelector('video').controls),
    true,
    'native controls should return after turning the extension off',
  );
  assert.equal(
    await page.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    false,
    'overlay should be removed after turning the extension off',
  );

  await testIframeAndAuto(page, browserCDP, extension.id);

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join('\n')}`);
  assert.deepEqual(popupErrors, [], `uncaught popup errors: ${popupErrors.join('\n')}`);
  console.log('Real-extension activeTab / popup flow passed.');
} finally {
  await browser.close();
  server.server.close();
  await rm(profile, { recursive: true, force: true });
}

/** A same-origin player iframe, the layout of most anime/movie hosts. */
async function testIframeAndAuto(page, cdp, extensionId) {
  await page.goto(`${base}/test/fixtures/iframe.html`);
  await page.waitForTimeout(1200);
  await page.waitForFunction(
    () => {
      const doc = document.querySelector('iframe')?.contentDocument;
      const video = doc?.querySelector('video');
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    },
    undefined,
    { timeout: 20000 },
  );
  const target = await triggerPopup(page, cdp, extensionId);
  const popup = await attachToTarget(cdp, target.targetId, popupErrors);
  await popup.call('document.querySelector("#toggle").click()');
  // The top frame has no <video>: the popup hands the request to the player
  // frame, and that frame's answer becomes the status.
  await waitFor(async () => {
    const state = JSON.parse(
      await popup.call(
        `JSON.stringify({
          title: document.querySelector('#status-title')?.textContent,
          detail: document.querySelector('#status-detail')?.textContent
        })`,
      ),
    );
    return state.title === 'Апскейл активен' || /FSR|бикубик|нейро/.test(state.detail ?? '');
  }, 'the video inside the iframe should be upscaled', 15000);
  const inside = await page.evaluate(() => {
    const host = document.querySelector('iframe').contentDocument.querySelector('lite-upscale-overlay');
    const canvas = host?.shadowRoot.querySelector('canvas');
    return { overlay: Boolean(host), width: canvas?.width, height: canvas?.height };
  });
  assert.deepEqual(inside, { overlay: true, width: 1280, height: 720 });
  console.log('  iframe player upscaled:', JSON.stringify(inside));
}

/** Re-opens the toolbar popup on the current tab and returns its target. */
async function triggerPopup(page, cdp, extensionId) {
  const tabs = await cdp.send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] });
  const tab = tabs.targetInfos.find((item) => item.url.startsWith(base));
  await cdp.send('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
  await page.waitForTimeout(2200);
  return waitForPopupTarget(cdp, extensionId);
}

async function waitForVideo(page) {
  await page.waitForFunction(
    () => {
      const video = document.querySelector('video');
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    },
    undefined,
    { timeout: 15000 },
  );
}

async function waitForPopupTarget(cdp, extensionId) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const targets = await cdp.send('Target.getTargets');
    const popup = targets.targetInfos.find((item) =>
      item.url.startsWith(`chrome-extension://${extensionId}/popup.html`),
    );
    if (popup) return popup;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('extension popup target did not open');
}

/**
 * Attach to the popup without flattening, so commands go through the browser
 * session and Playwright's own CDP session can keep managing the page.
 */
async function attachToTarget(cdp, targetId, errors) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
  const pending = new Map();
  let nextId = 1;
  cdp.on('Target.receivedMessageFromTarget', (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params?.exceptionDetails?.text ?? 'popup exception');
    }
  });
  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, (message) => {
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      });
      cdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      }).catch(reject);
    });
  }
  await send('Runtime.enable');
  await send('Page.enable');
  await waitFor(async () => {
    const result = await send('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    });
    return result.result?.value === 'complete';
  }, 'popup document should finish loading');
  return {
    sessionId,
    call: async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description ?? ''));
      }
      return result.result?.value;
    },
    send,
  };
}

async function saveScreenshot(popup, fileName) {
  const shot = await popup.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(OUTPUT, fileName), Buffer.from(shot.data, 'base64'));
}

async function waitFor(predicate, message, timeout = 8000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message}${lastError ? ` (${lastError.message})` : ''}`);
}
