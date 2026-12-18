/**
 * Browser-level tests. They run the real content bundle in a Chromium page
 * with a small runtime-message shim, so the full WebGL pipeline and the
 * overlay state machine are exercised without needing a toolbar click.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';
import pngjs from 'pngjs';
import { findBrowser, serve } from './lib.mjs';

const { PNG } = pngjs;
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUTPUT = path.join(ROOT, 'test-output');
const CONTENT = path.join(ROOT, 'dist', 'content.js');
const HARNESS = path.join(OUTPUT, 'render-harness.js');
const pageErrors = [];

await mkdir(OUTPUT, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(ROOT, 'test', 'render-harness.js')],
  outfile: HARNESS,
  bundle: true,
  format: 'iife',
  target: ['chrome109'],
  loader: { '.glsl': 'text' },
  logLevel: 'warning',
});

const executablePath = findBrowser();
const sameOrigin = await serve(ROOT);
const crossOrigin = await serve(ROOT);
const base = `http://127.0.0.1:${sameOrigin.port}`;
const cross = `http://127.0.0.1:${crossOrigin.port}`;

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 1,
  locale: 'ru-RU',
});
context.on('page', (page) => {
  page.on('pageerror', (error) => pageErrors.push(error.message));
});

try {
  await testRenderer();
  await run('upscale FSR renders a paused video and matches native content', testVideoUpscale);
  await run('native controls become a working custom control bar', testCustomControls);
  await run('custom controls auto-hide and keep keyboard shortcuts', testControlFocusAndAutoHide);
  await run('site-enabled native controls pause and resume the overlay', testNativeControlsSuspend);
  await run('suspends and resumes when the displayed size changes', testResizeSuspend);
  await run('cross-origin video without CORS fails gracefully', testCrossOrigin);
  await run('no video / no frame / not-needed produce clear errors', testUnavailable);
  await run('finds a video inside an open shadow root', testShadowDom);
  await run('works with a player-container fullscreen', testContainerFullscreen);
  await run('finds the video inside a same-origin player iframe', testIframePlayer);
  await run('automatic mode starts without a click', testAutomaticMode);

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join('\n')}`);
  console.log('\nAll browser tests passed.');
} finally {
  await context.close();
  await browser.close();
  sameOrigin.server.close();
  crossOrigin.server.close();
}

async function testRenderer() {
  await run('WebGL2 renderer produces correctly oriented colours in all modes', async () => {
    const page = await context.newPage();
    await page.goto(`${base}/test/fixtures/blank.html`);
    await page.addScriptTag({ path: HARNESS });
    const result = await page.evaluate(() => window.runRenderTest());
    assert.equal(result.glError, 0);
    for (const mode of ['fsr', 'bicubic', 'bilinear']) {
      for (const sharpness of [0, 85]) {
        const r = result.results[`${mode}-${sharpness}`];
        assert.equal(r.error, 0, `${mode}-${sharpness} GL error`);
        assertColor(r.topLeft, [255, 0, 0], `${mode}-${sharpness} top-left`);
        assertColor(r.topRight, [0, 255, 0], `${mode}-${sharpness} top-right`);
        assertColor(r.bottomLeft, [0, 0, 255], `${mode}-${sharpness} bottom-left`);
        assertColor(r.bottomRight, [255, 255, 255], `${mode}-${sharpness} bottom-right`);
      }
    }
    assert.equal(result.animeSupported, true, 'Anime4K needs EXT_color_buffer_float');
    const anime = result.results.anime;
    assert.ok(anime && !anime.thrown, `Anime4K render failed: ${anime?.thrown ?? 'no result'}`);
    assert.equal(anime.error, 0, 'Anime4K GL error');
    assertColor(anime.topLeft, [255, 0, 0], 'anime top-left');
    assertColor(anime.topRight, [0, 255, 0], 'anime top-right');
    assertColor(anime.bottomLeft, [0, 0, 255], 'anime bottom-left');
    assertColor(anime.bottomRight, [255, 255, 255], 'anime bottom-right');
    await page.close();
  });
}

async function testVideoUpscale() {
  const page = await openPlayer('controls=0&w=1280&h=720');
  await pauseAt(page, 2.5);
  const initial = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(initial.ok, true);
  assert.equal(initial.enabled, false);
  assert.ok(initial.candidate, 'status should advertise the available video');
  assert.deepEqual(initial.candidate.source, { width: 960, height: 540 });
  assert.deepEqual(initial.candidate.target, { width: 1280, height: 720 });

  const native = await page.locator('video').screenshot({ path: path.join(OUTPUT, 'native.png') });

  let status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.active, true);
  assert.equal(status.mode, 'fsr');
  assert.deepEqual(status.source, { width: 960, height: 540 });
  assert.deepEqual(status.output, { width: 1280, height: 720 });

  await page.waitForTimeout(200);
  const dom = await page.evaluate(() => {
    const host = document.querySelector('lite-upscale-overlay');
    const root = host?.shadowRoot;
    const canvas = root?.querySelector('canvas');
    const bar = root?.querySelector('.bar');
    const video = window.__video;
    return {
      host: Boolean(host),
      canvasWidth: canvas?.width,
      canvasHeight: canvas?.height,
      canvasCssWidth: canvas ? getComputedStyle(canvas).width : null,
      barVisible: bar?.classList.contains('visible') ?? false,
      controls: video.controls,
      hostDisplay: host ? host.style.display : null,
    };
  });
  assert.equal(dom.host, true);
  assert.equal(dom.canvasWidth, 1280);
  assert.equal(dom.canvasHeight, 720);
  assert.equal(dom.canvasCssWidth, '1280px');
  assert.equal(dom.barVisible, false, 'a site with its own controls must not get our bar');
  assert.equal(dom.controls, false);
  assert.notEqual(dom.hostDisplay, 'none');

  // Injecting the script again must reuse the live controller rather than
  // creating a second overlay/session.
  await page.addScriptTag({ path: CONTENT });
  await page.waitForFunction(
    () => Array.isArray(window.__liteListeners) && window.__liteListeners.length === 2,
    undefined,
    { timeout: 5000 },
  );
  const afterReinject = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(afterReinject.active, true);
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('lite-upscale-overlay').length),
    1,
    're-injection must not create a second overlay',
  );
  const idempotent = await send(page, {
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: true,
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(idempotent.active, true, 'enabling an active session must be a no-op');

  const enhanced = await page.locator('video').screenshot({ path: path.join(OUTPUT, 'fsr.png') });
  assertSimilarImages(native, enhanced, 25, 18);

  const before = await page.evaluate(() => window.__video.currentTime);
  await page.evaluate(() => window.__video.play());
  // Software rendering in CI can stall playback for a moment: allow time.
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => window.__video.currentTime);
  assert.ok(after > before + 0.3, 'video should keep playing while upscaled');
  assert.equal((await send(page, { type: 'LITE_UPSCALE_STATUS' })).active, true);

  status = await send(page, {
    type: 'LITE_UPSCALE_CONFIGURE',
    settings: { mode: 'anime', sharpness: 85 },
  });
  assert.equal(status.active, true);
  // The CNN programs compile one per frame; until then FSR is on screen.
  assert.ok(status.mode === 'anime' || (status.mode === 'fsr' && status.compileProgress > 0));
  assert.equal(status.preferredMode, 'anime');
  assert.deepEqual(status.output, { width: 1280, height: 720 });
  status = await waitForStatus(page, (s) => s.enabled && s.mode === 'anime', 15000);

  status = await send(page, {
    type: 'LITE_UPSCALE_CONFIGURE',
    settings: { mode: 'bicubic', sharpness: 60 },
  });
  assert.equal(status.active, true);
  assert.equal(status.mode, 'bicubic');
  assert.equal(status.sharpness, 60);

  status = await send(page, {
    type: 'LITE_UPSCALE_CONFIGURE',
    settings: { mode: 'bicubic', sharpness: 0 },
  });
  assert.equal(status.sharpness, 0);

  status = await send(page, {
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: false,
    settings: { mode: 'bicubic', sharpness: 0 },
  });
  assert.equal(status.enabled, false);
  assert.equal(status.active, false);
  status = await send(page, {
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: false,
    settings: { mode: 'bicubic', sharpness: 0 },
  });
  assert.equal(status.enabled, false);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))), false);
  await page.close();
}

async function testCustomControls() {
  const page = await openPlayer('controls=1&w=1280&h=720&testui=1');
  await pauseAt(page, 1.5);
  let status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.active, true);

  const initial = await page.evaluate(() => {
    const host = document.querySelector('lite-upscale-overlay');
    const root = host.shadowRoot;
    return {
      controls: window.__video.controls,
      barVisible: root.querySelector('.bar').classList.contains('visible'),
      playLabel: root.querySelector('.play').getAttribute('aria-label'),
      muteLabel: root.querySelector('.mute').getAttribute('aria-label'),
      hostTabIndex: host.tabIndex,
    };
  });
  assert.equal(initial.controls, false);
  assert.equal(initial.barVisible, true);
  assert.equal(initial.playLabel, 'Воспроизвести');
  assert.equal(initial.muteLabel, 'Включить звук');

  // With browser controls hidden, clicking the picture and pressing Space
  // keep working like the native player.
  await page.evaluate(() => {
    const video = window.__video;
    window.__siteClickCount = 0;
    window.__siteClickHandler = () => {
      window.__siteClickCount++;
      if (video.paused) video.play();
      else video.pause();
    };
    video.addEventListener('click', window.__siteClickHandler);
  });
  await page.locator('video').click({ position: { x: 600, y: 300 } });
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__video.paused), false, 'clicking the picture should play');
  assert.equal(await page.evaluate(() => window.__siteClickCount), 1);
  assert.equal(await page.evaluate(() => document.activeElement === window.__video), true);
  await page.evaluate(() => window.__video.removeEventListener('click', window.__siteClickHandler));
  await page.keyboard.press('Space');
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__video.paused), true, 'Space should pause');

  await page.locator('lite-upscale-overlay').locator('.play').click();
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.__video.paused), false);
  assert.equal(
    await page.locator('lite-upscale-overlay').locator('.play').getAttribute('aria-label'),
    'Пауза',
  );
  await page.locator('lite-upscale-overlay').locator('.play').click();
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__video.paused), true);

  await page
    .locator('lite-upscale-overlay')
    .locator('.seek')
    .evaluate((input) => {
      input.value = '3';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  await page.waitForTimeout(300);
  assert.ok(Math.abs((await page.evaluate(() => window.__video.currentTime)) - 3) < 0.2);

  await page.locator('lite-upscale-overlay').locator('.mute').click();
  assert.equal(await page.evaluate(() => window.__video.muted), false);
  await page.locator('lite-upscale-overlay').locator('.mute').click();
  assert.equal(await page.evaluate(() => window.__video.muted), true);

  await page.locator('lite-upscale-overlay').locator('.fullscreen').click();
  await page.waitForFunction(
    () => document.fullscreenElement?.localName === 'lite-upscale-overlay',
    undefined,
    { timeout: 5000 },
  );
  status = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(status.active, true);
  assert.equal(status.fullscreen, true);
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(
    () => document.fullscreenElement === null,
    undefined,
    { timeout: 5000 },
  );
  await page.waitForTimeout(150);
  status = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(status.active, true);
  assert.equal(status.fullscreen, false);

  // A site that puts the <video> itself into fullscreen: native video takes
  // over, the session pauses, and resumes on exit.
  await page.locator('#fs-video').click();
  await page.waitForFunction(
    () => document.fullscreenElement?.localName === 'video',
    undefined,
    { timeout: 5000 },
  );
  status = await waitForStatus(page, (s) => s.enabled && !s.active && s.reason === 'fullscreen-video');
  assert.equal(status.enabled, true);
  assert.equal(await page.evaluate(() => window.__video.controls), true);
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(
    () => document.fullscreenElement === null,
    undefined,
    { timeout: 5000 },
  );
  await waitForStatus(page, (s) => s.enabled && s.active);
  assert.equal(await page.evaluate(() => window.__video.controls), false);

  status = await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  assert.equal(status.enabled, false);
  assert.equal(await page.evaluate(() => window.__video.controls), true);
  await page.close();
}

async function testControlFocusAndAutoHide() {
  const page = await openPlayer('controls=1&w=1280&h=720');
  await pauseAt(page, 1);
  await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  const overlay = page.locator('lite-upscale-overlay');
  const barVisible = () =>
    page.evaluate(
      () => document.querySelector('lite-upscale-overlay').shadowRoot.querySelector('.bar').classList.contains('visible'),
    );

  await overlay.locator('.play').click();
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__video.paused), false);

  // Move the pointer away and let the idle timer run. A focused button after
  // a mouse click must not keep the controls visible forever.
  await page.mouse.move(5, 5);
  await page.waitForTimeout(3200);
  assert.equal(await barVisible(), false, 'controls should auto-hide while playing');

  await page.mouse.move(600, 350);
  await page.waitForTimeout(300);
  assert.equal(await barVisible(), true, 'moving over the video should bring the controls back');

  // K must still pause the video while a control-bar button owns focus.
  await overlay.locator('.play').focus();
  await page.keyboard.press('k');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__video.paused), true);

  await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  await page.close();
}

async function testNativeControlsSuspend() {
  const page = await openPlayer('controls=0&w=1280&h=720');
  await pauseAt(page, 1);
  await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  await waitForStatus(page, (s) => s.enabled && s.active);

  await page.evaluate(() => {
    window.__video.controls = true;
  });
  const suspended = await waitForStatus(page, (s) => s.enabled && !s.active && s.reason === 'native-controls');
  assert.equal(suspended.enabled, true);
  assert.equal(await page.evaluate(() => window.__video.controls), true);
  assert.equal(
    await page.evaluate(() => document.querySelector('lite-upscale-overlay').style.display),
    'none',
  );

  await page.evaluate(() => {
    window.__video.controls = false;
  });
  await waitForStatus(page, (s) => s.enabled && s.active);
  await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  await page.close();
}

async function testResizeSuspend() {
  const page = await openPlayer('controls=1&w=1280&h=720');
  await pauseAt(page, 2);
  await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  await waitForStatus(page, (s) => s.enabled && s.active);

  await page.evaluate(() => {
    for (const el of [window.__video, document.querySelector('#wrap')]) {
      el.style.width = '480px';
      el.style.height = '270px';
    }
  });
  const paused = await waitForStatus(page, (s) => s.enabled && !s.active && s.reason === 'not-needed');
  assert.equal(paused.enabled, true);
  assert.equal(await page.evaluate(() => window.__video.controls), true);
  assert.equal(
    await page.evaluate(() => document.querySelector('lite-upscale-overlay').style.display),
    'none',
  );

  await page.evaluate(() => {
    for (const el of [window.__video, document.querySelector('#wrap')]) {
      el.style.width = '1280px';
      el.style.height = '720px';
    }
  });
  await waitForStatus(page, (s) => s.enabled && s.active);
  assert.equal(await page.evaluate(() => window.__video.controls), false);
  assert.equal(
    await page.evaluate(() => document.querySelector('lite-upscale-overlay').shadowRoot.querySelector('canvas').width),
    1280,
  );
  await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  await page.close();
}

async function testCrossOrigin() {
  const src = `${cross}/test/fixtures/flower.mp4`;
  const page = await openPlayer(`controls=1&w=1280&h=720&src=${encodeURIComponent(src)}`);
  await pauseAt(page, 1);
  const status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true, 'the wish is remembered even if the source cannot be read');
  assert.equal(status.active, false);
  assert.equal(status.error?.code, 'cross-origin');
  assert.equal(await page.evaluate(() => window.__video.controls), true);
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))), false);
  await page.close();
}

async function testUnavailable() {
  let page = await openPage(`${base}/test/fixtures/novideo.html`);
  let status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.enabled, true, 'the switch stays on while the video is missing');
  assert.equal(status.active, false);
  assert.equal(status.error?.code, 'no-video');
  await page.close();

  page = await openPage(`${base}/test/fixtures/noframe.html`);
  status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.enabled, true);
  assert.equal(status.active, false);
  assert.equal(status.error?.code, 'no-frame');
  await page.close();

  page = await openPlayer('controls=0&w=640&h=360');
  await pauseAt(page, 1);
  status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.enabled, true);
  assert.equal(status.active, false);
  assert.equal(status.error?.code, 'not-needed');
  await page.close();
}

async function testShadowDom() {
  const page = await openPage(`${base}/test/fixtures/shadow.html`);
  await waitForVideo(page);
  await pauseAt(page, 2);
  const status = await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(status.active, true);
  const dom = await page.evaluate(() => {
    const root = document.querySelector('#host').shadowRoot;
    const host = root.querySelector('lite-upscale-overlay');
    const canvas = host?.shadowRoot.querySelector('canvas');
    return {
      host: Boolean(host),
      canvasWidth: canvas?.width,
      canvasHeight: canvas?.height,
      controls: window.__video.controls,
    };
  });
  assert.equal(dom.host, true);
  assert.equal(dom.canvasWidth, 1280);
  assert.equal(dom.canvasHeight, 720);
  assert.equal(dom.controls, false);
  await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  await page.close();
}

async function testIframePlayer() {
  const page = await openPage(`${base}/test/fixtures/iframe.html`);
  await page.waitForTimeout(800);
  const frame = page.frameLocator('#frame');
  await frame.locator('video').waitFor({ timeout: 15000 });
  await page.waitForFunction(
    () => {
      const video = document.querySelector('#frame')?.contentDocument?.querySelector('video');
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    },
    undefined,
    { timeout: 15000 },
  );
  const status = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(status.ok, true);
  assert.ok(status.embedded, 'the top frame should report the player iframe');

  // The popup sends the enable request to every frame; the iframe answers.
  const enabled = await sendToFrame(page, {
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: true,
    focus: true,
    settings: { mode: 'fsr', sharpness: 85 },
  });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.active, true);
  assert.equal(
    await page.evaluate(
      () => Boolean(document.querySelector('#frame').contentDocument.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas')),
    ),
    true,
    'the overlay must be created inside the iframe',
  );
  await sendToFrame(page, {
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: false,
    settings: { mode: 'fsr', sharpness: 85 },
  });
  await page.close();
}

/** Dispatches a message to the content script of the first sub-frame. */
async function sendToFrame(page, message) {
  return page.evaluate((value) => {
    const frame = document.querySelector('iframe');
    const listeners = frame?.contentWindow?.__liteListeners || [];
    if (!listeners.length) {
      throw new Error('the iframe did not receive the content script');
    }
    return new Promise((resolve, reject) => {
      for (const listener of [...listeners].reverse()) {
        const result = listener(
          value,
          { frameId: 7, tab: { id: 1 } },
          (response) => resolve(response),
        );
        if (result === true) return;
      }
      reject(new Error('message port closed'));
    });
  }, message);
}

async function testAutomaticMode() {
  const page = await openPage(`${base}/test/fixtures/player.html?controls=1&w=1280&h=720`);
  await waitForVideo(page);
  await pauseAt(page, 1);
  // The worker would send this after injecting; the page arms itself.
  const reply = await page.evaluate(
    () =>
      new Promise((resolve) => {
        window.__liteListeners[window.__liteListeners.length - 1](
          { type: 'LITE_UPSCALE_AUTO_ON', settings: { mode: 'fsr', sharpness: 85, auto: true } },
          { frameId: 0, tab: { id: 1 } },
          resolve,
        );
      }),
  );
  assert.equal(reply.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const status = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(status.enabled, true, 'automatic mode should start the session by itself');
  assert.equal(status.active, true);
  assert.equal(
    await page.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    true,
  );
  // Turning it off is respected: the scan must not switch it back on, and the
  // overlay and its WebGL canvas must be gone for good.
  await send(page, { type: 'LITE_UPSCALE_SET_ENABLED', enabled: false, settings: { mode: 'fsr', sharpness: 85, auto: true } });
  await new Promise((resolve) => setTimeout(resolve, 4500));
  const afterOff = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(afterOff.enabled, false, 'the automatic scan must not restart it');
  assert.equal(
    await page.evaluate(() => Boolean(document.querySelector('lite-upscale-overlay'))),
    false,
    'no overlay is left behind',
  );
  assert.equal(await page.evaluate(() => window.__video.controls), true, 'native controls are back');
  await page.close();
}

async function testContainerFullscreen() {
  const page = await openPlayer('controls=1&w=1280&h=720&testui=1');
  await pauseAt(page, 2);
  await send(page, {
    type: 'LITE_UPSCALE_TOGGLE',
    settings: { mode: 'fsr', sharpness: 85 },
  });
  await waitForStatus(page, (s) => s.enabled && s.active);
  await page.locator('#fs-container').click();
  await page.waitForFunction(
    () => document.fullscreenElement?.id === 'wrap',
    undefined,
    { timeout: 5000 },
  );
  await page.waitForTimeout(300);
  const status = await send(page, { type: 'LITE_UPSCALE_STATUS' });
  assert.equal(status.active, true);
  assert.equal(
    await page.evaluate(
      () => Boolean(document.querySelector('lite-upscale-overlay')?.shadowRoot.querySelector('canvas')),
    ),
    true,
  );
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(
    () => document.fullscreenElement === null,
    undefined,
    { timeout: 5000 },
  );
  await send(page, { type: 'LITE_UPSCALE_TOGGLE' });
  await page.close();
}

async function openPlayer(query) {
  const page = await openPage(`${base}/test/fixtures/player.html?${query}`);
  await waitForVideo(page);
  return page;
}

async function openPage(url) {
  const page = await context.newPage();
  await page.addInitScript(installMessageShim);
  await page.goto(url);
  await page.addScriptTag({ path: CONTENT });
  await page.waitForFunction(
    () => Array.isArray(window.__liteListeners) && window.__liteListeners.length === 1,
    undefined,
    { timeout: 5000 },
  );
  return page;
}

async function waitForVideo(page) {
  await page.waitForFunction(
    () => {
      const video = window.__video || document.querySelector('video');
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    },
    undefined,
    { timeout: 15000 },
  );
}

async function pauseAt(page, time) {
  await page.evaluate(async (t) => {
    const video = window.__video || document.querySelector('video');
    video.pause();
    if (video.readyState < 1) return;
    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        video.removeEventListener('seeked', done);
        resolve();
      };
      video.addEventListener('seeked', done);
      video.currentTime = t;
      setTimeout(done, 1500);
    });
  }, time);
  await page.waitForTimeout(200);
}

async function send(page, message) {
  return page.evaluate((value) => window.__liteSend(value), message);
}

async function waitForStatus(page, predicate, timeout = 6000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await send(page, { type: 'LITE_UPSCALE_STATUS' });
    if (predicate(last)) return last;
    await page.waitForTimeout(100);
  }
  throw new Error(`status condition not reached: ${JSON.stringify(last)}`);
}

function assertColor(actual, expected, label) {
  for (let i = 0; i < 3; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= 16,
      `${label}: got ${actual.slice(0, 3).join(',')}, expected ~${expected.join(',')}`,
    );
  }
}

function assertSimilarImages(a, b, maxMeanDiff, maxBrightnessDiff) {
  const left = PNG.sync.read(a);
  const right = PNG.sync.read(b);
  assert.equal(left.width, right.width, 'screenshot widths differ');
  assert.equal(left.height, right.height, 'screenshot heights differ');
  assert.ok(left.width > 0 && left.height > 0);
  let diff = 0;
  let brightnessLeft = 0;
  let brightnessRight = 0;
  const pixels = left.width * left.height;
  for (let i = 0; i < left.data.length; i += 4) {
    const lr = left.data[i];
    const lg = left.data[i + 1];
    const lb = left.data[i + 2];
    const rr = right.data[i];
    const rg = right.data[i + 1];
    const rb = right.data[i + 2];
    diff += Math.abs(lr - rr) + Math.abs(lg - rg) + Math.abs(lb - rb);
    brightnessLeft += lr + lg + lb;
    brightnessRight += rr + rg + rb;
  }
  const meanDiff = diff / (pixels * 3);
  const meanLeft = brightnessLeft / (pixels * 3);
  const meanRight = brightnessRight / (pixels * 3);
  assert.ok(
    meanRight > 15,
    `upscaled image looks black (mean brightness ${meanRight.toFixed(1)})`,
  );
  assert.ok(
    Math.abs(meanLeft - meanRight) < maxBrightnessDiff,
    `image brightness changed too much (${meanLeft.toFixed(1)} vs ${meanRight.toFixed(1)})`,
  );
  assert.ok(
    meanDiff < maxMeanDiff,
    `upscaled output differs too much from native content (mean ${meanDiff.toFixed(2)})`,
  );
}

async function run(name, fn) {
  process.stdout.write(`• ${name} ... `);
  try {
    await fn();
    console.log('ok');
  } catch (error) {
    console.log('FAIL');
    throw error;
  }
}

function installMessageShim() {
  const listeners = [];
  window.__liteListeners = listeners;
  window.__liteSend = (message) =>
    new Promise((resolve, reject) => {
      if (!listeners.length) {
        reject(new Error('Receiving end does not exist'));
        return;
      }
      // Like the real message system: the first listener to answer wins,
      // and installing the script twice leaves two live listeners. Only the
      // newest one is "the top frame"; re-injections get another frame id.
      const senders = listeners.map((_, index) => ({
        frameId: index === listeners.length - 1 ? 0 : index + 1,
        tab: { id: 1 },
      }));
      for (const [index, listener] of listeners.entries()) {
        const result = listener(message, senders[index], (response) => resolve(response));
        if (result === true) return;
      }
      reject(new Error('message port closed'));
    });
  const current = window.chrome || {};
  current.runtime = {
    getManifest() {
      return { version: '0.3.6' };
    },
    getURL(path) {
      return `chrome-extension://lite-upscale/${path}`;
    },
    get id() {
      return 'lite-upscale';
    },
    onMessage: {
      addListener(listener) {
        listeners.push(listener);
      },
    },
    sendMessage(message) {
      const auto = window.__liteAutoBackground;
      return Promise.resolve(auto ? auto(message) : null);
    },
  };
  window.chrome = current;
  window.__liteBackgroundCalls = [];
  // Stand-in for the service worker: records what the page reports and can
  // make automatic mode act (see the automatic-mode tests).
  window.__liteAutoBackground = (message) => {
    window.__liteBackgroundCalls.push(message.type);
    return { settings: window.__liteAutoSettings ?? null };
  };
}
