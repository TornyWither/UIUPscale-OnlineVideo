import { Controller } from './controller.js';
import { announceFrameVideo, createFrameBus, frameRole } from './frames.js';
import { setSubFrameOffset } from './measure.js';

const HOST_KEY = '__liteUpscaleContentHost';
const currentVersion = readVersion();
const host = (globalThis[HOST_KEY] ??= {
  version: currentVersion,
  controller: null,
  bus: null,
  token: null,
});

if (host.version !== currentVersion) {
  try {
    host.controller?.dispose?.();
  } catch {
    // The old controller may belong to an older version of the extension.
  }
  host.version = currentVersion;
  host.controller = null;
}
if (!host.bus) host.bus = createFrameBus(onFrameMessage);
if (!host.controller) host.controller = new Controller({ bus: host.bus });

// Auto mode: remember our tab so "off" can reach every frame of it, and take
// the settings the worker left in __liteUpscaleAutoBoot.
const boot = globalThis.__liteUpscaleAutoBoot;
if (boot && typeof boot.tabId === 'number' && chrome.runtime.id) {
  host.tabId = boot.tabId;
  host.runtimeKey = chrome.runtime.getURL('').split('://')[1].split('/')[0];
}
if (boot?.settings) host.controller.setSettings?.(boot.settings);

// The popup is not required for a remembered site: use the saved quality.
const settingsArea = globalThis.chrome?.storage?.local;
if (settingsArea) {
  settingsArea
    .get('settings')
    .then((stored) => {
      if (stored?.settings) host.controller.setSettings?.(stored.settings);
    })
    .catch(() => {});
}

// Every injection installs a listener bound to a fresh token. Old listeners
// (from an earlier injection or an extension reload in the same world) become
// inert, while the controller is kept so an active session is not lost.
const token = {};
host.token = token;
const controller = host.controller;

// Automatic mode. While the switch is on, the background worker keeps a
// dynamic content-script registration alive, so this bundle starts on every
// page by itself. The page then finds out from storage whether it should run,
// and reacts to the switch changing without any messaging.
const AUTO_KEY = '__liteUpscaleAuto';
const AUTO_INTERVAL_MS = 2000;

host.auto ??= {
  timer: 0,
  running: false,
  /** Page was started by the automatic mode, not by a click. */
  armed: false,
};

/** The settings live in storage; the popup writes the same object. */
async function readAutoSettings() {
  try {
    const stored = await chrome.storage.local.get('settings');
    return stored?.settings ?? null;
  } catch {
    return null;
  }
}

/** Player iframes tell their page which video they hold. */
function announceVideos() {
  if (host.auto.announced) return;
  const { isSub } = frameRole();
  if (!isSub) return;
  const playing = document.querySelector('video:not([paused])');
  const any = playing || document.querySelector('video');
  if (!any) return;
  host.auto.announced = true;
  announceFrameVideo(host.bus, any);
}

/** One automatic pass: start (or keep alive) the session for the best video. */
function tick(settings) {
  if (!host.auto.running) return;
  try {
    host.controller?.automatic?.(settings ?? host.controller.settings, true);
  } catch {
    // A page that breaks the DOM query must not stop the scan.
  }
}

/**
 * Arm the automatic scan for this page. `settings` comes from storage when the
 * page loaded by itself, or from the popup when it is switched on right now.
 */
globalThis[AUTO_KEY] = {
  activate(settings) {
    if (host.auto.running) {
      if (settings) tick(settings);
      return;
    }
    host.auto.running = true;
    host.auto.armed = true;
    host.controller?.rearm?.();
    if (settings) host.controller?.setSettings?.(settings);
    tick(settings);
    announceVideos();

    host.auto.timer = setInterval(() => tick(), AUTO_INTERVAL_MS);
    // New videos, resumed playback and lazy players: react at once.
    document.addEventListener('play', onAutoActivity, true);
    document.addEventListener('loadeddata', onAutoActivity, true);
    document.addEventListener('durationchange', onAutoActivity, true);
    window.addEventListener('scroll', onAutoActivity, { passive: true });
  },
  stop() {
    teardownAuto();
  },
};

function onAutoActivity() {
  announceVideos();
  tick();
}

/** Switch off and stop whatever this page started automatically. */
function teardownAuto() {
  const wasRunning = host.auto.running;
  host.auto.running = false;
  clearInterval(host.auto.timer);
  host.auto.timer = 0;
  document.removeEventListener('play', onAutoActivity, true);
  document.removeEventListener('loadeddata', onAutoActivity, true);
  document.removeEventListener('durationchange', onAutoActivity, true);
  window.removeEventListener('scroll', onAutoActivity);
  if (!wasRunning) return;
  // Only an automatic session is stopped: one the user started by hand stays.
  if (host.auto.armed) {
    host.controller?.handle?.({ type: 'LITE_UPSCALE_SET_ENABLED', enabled: false }).catch(() => {});
    host.auto.armed = false;
  }
}

// Coming back to a tab whose player had to rebuild its video: retry at once.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') host.controller?.onVisible?.();
});

/**
 * The page learns the switch state by itself: on load, and whenever it changes
 * (so every open tab follows the checkbox immediately).
 */
async function syncAutoFromStorage() {
  const settings = await readAutoSettings();
  const on = settings?.auto === true;
  if (on) {
    globalThis[AUTO_KEY].activate(settings);
  } else if (host.auto.running) {
    teardownAuto();
  }
}

try {
  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !('settings' in changes)) return;
      const settings = changes.settings.newValue;
      if (settings?.auto === true) {
        host.controller?.rearm?.();
        globalThis[AUTO_KEY].activate(settings);
      } else {
        teardownAuto();
      }
    });
  }
} catch {
  // Storage is unavailable in a page that is not an extension context.
}

syncAutoFromStorage().catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (host.token !== token) return undefined;
  if (message?.type === 'LITE_UPSCALE_AUTO_ON') {
    globalThis[AUTO_KEY]?.activate(message.settings);
    sendResponse({ ok: true, armed: host.auto.running });
    return undefined;
  }
  if (message?.type === 'LITE_UPSCALE_AUTO_OFF') {
    teardownAuto();
    sendResponse({ ok: true });
    return undefined;
  }
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('LITE_UPSCALE_')) {
    return undefined;
  }
  // The popup talks to the top frame first; frames nested in it are reached
  // only after that, with frameId set. A missing frameId is the top frame.
  // A message from the popup has no frameId when it comes from the top frame
  // of the tab; nested frames always carry theirs.
  const fromTop = !sender || sender.frameId === undefined || sender.frameId === 0;
  // The popup can ask only the nested frames (the player may live there).
  if (fromTop && message.fromTop === false) return undefined;
  controller
    .handle(message)
    .then((response) => sendResponse(fromTop ? response : { ...response, frame: true }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: {
          code: 'content-error',
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        },
      });
    });
  // Keep the message channel open for the asynchronous response.
  return true;
});

/**
 * Cross-frame messages: sub-frames announce videos and ask where they are,
 * an enclosing page answers and relays the offset. Everything is same-origin
 * (cross-origin frames simply never hear each other) and nothing is written to
 * storage, so this costs nothing while inactive.
 */
function onFrameMessage(message) {
  const controller = host.controller;
  if (!controller || host.token !== token) return;
  const { isTop, isSub } = frameRole();
  if (isTop) {
    if (message.type === 'frame-where' && typeof message.nonce === 'string') {
      const frame = findFrameContaining(message.area);
      const rect = frame?.getBoundingClientRect();
      host.bus.post({
        type: 'frame-bounds',
        nonce: message.nonce,
        x: rect ? rect.x + frame.clientLeft : 0,
        y: rect ? rect.y + frame.clientTop : 0,
        width: rect ? frame.clientWidth : 0,
        height: rect ? frame.clientHeight : 0,
      });
    } else if (message.type === 'frame-announce') {
      controller.handle({
        type: 'LITE_UPSCALE_ANNOUNCE',
        video: message.video,
        frame: message.frame,
        area: message.area,
      });
    }
  } else if (isSub) {
    if (message.type === 'frame-bounds' && Array.isArray(message.offset)) {
      // Relayed by the page that encloses this frame.
      controller.handle({ type: 'LITE_UPSCALE_FRAME_OFFSET', offset: message.offset });
      setSubFrameOffset(message.offset);
    } else if (message.type === 'frame-announce' && message.frame !== undefined) {
      // Relay upwards: an iframe inside an iframe.
      host.bus.post(message);
    }
  }
}

/**
 * Pick the iframe the request came from. Each frame has its own viewport and
 * screen coordinates, so the requester sends its playable area; the iframe
 * whose box best covers that area on screen is the right one.
 */
function findFrameContaining(area) {
  const frames = [...document.querySelectorAll('iframe, frame')]
    .map((frame) => ({ frame, rect: frame.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width > 0 && rect.height > 0);
  if (!frames.length) return null;
  if (!area) return frames[0].frame;
  let best = null;
  for (const candidate of frames) {
    const { rect } = candidate;
    const overlapW = Math.min(area.width, rect.right) - Math.max(0, rect.left);
    const overlapH = Math.min(area.height, rect.bottom) - Math.max(0, rect.top);
    const overlap = Math.max(0, overlapW) * Math.max(0, overlapH);
    if (!best || overlap > best.overlap) best = { ...candidate, overlap };
  }
  return best.frame;
}

function readVersion() {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return 'dev';
  }
}
