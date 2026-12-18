/**
 * Background service worker for "Use automatically".
 *
 * The switch works through a dynamically registered content script: while it is
 * on, every page (and every same-origin frame in it) runs the bundle as soon as
 * it loads, so the upscale starts by itself — no per-tab injection race and no
 * dependency on tab events. Registration is persisted, so it survives a
 * browser restart.
 *
 * The worker itself only reacts to:
 *   - install/update and browser start  → restore the registration;
 *   - the settings changing            → register or unregister;
 *   - a NUDGE from the popup           → inject into the tabs already open,
 *                                        which the registration cannot reach.
 * It has no timers and does nothing while the switch is off.
 */
import { loadSettings } from '../shared/settings.js';
import { SITES_KEY, loadSites } from '../shared/sites.js';

/** Id of the dynamic registration. */
const SCRIPT_ID = 'lite-upscale-auto';

/** Pages the browser never lets an extension script. */
export const UNSCRIPTABLE = /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|safari-web-extension):/i;

chrome.runtime.onInstalled.addListener(() => {
  syncRegistration().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  syncRegistration().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  syncRegistration().catch(() => {});
  // Switching on must reach pages that are already open, not only the ones
  // loaded after the registration: inject into them right away.
  const now = changes.settings?.newValue;
  if (now?.auto === true || changes.auto?.newValue === true) {
    armOpenTabs().catch(() => {});
  }
  // A newly remembered site must reach the page that is open right now.
  if (SITES_KEY in changes) {
    const next = changes[SITES_KEY].newValue ?? {};
    const prev = changes[SITES_KEY].oldValue ?? {};
    const added = Object.keys(next).filter((origin) => !(origin in prev));
    if (added.length) armOpenTabs().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'LITE_UPSCALE_NUDGE') return undefined;
  armOpenTabs()
    .then((count) => sendResponse({ ok: true, tabs: count }))
    .catch(() => sendResponse({ ok: false }));
  return true;
});

/**
 * Keeps the content script running on the pages that need it:
 *   - the global "use automatically" switch  → every page;
 *   - the per-site memory                    → those origins only.
 *
 * Without the second part a remembered site would only work until the next
 * reload or until the browser discards the tab — exactly the case of a page
 * that loses its video while the user is on another tab.
 */
async function syncRegistration() {
  const [settings, sites] = await Promise.all([loadSettings(), loadSites()]);
  const patterns = settings.auto ? ['<all_urls>'] : sitePatterns(sites);

  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  const current = registered.find((script) => script.id === SCRIPT_ID);
  if (current && current.matches?.join(',') === patterns.join(',')) return;

  if (current) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  if (!patterns.length) return;
  await chrome.scripting.registerContentScripts([
    {
      id: SCRIPT_ID,
      matches: patterns,
      js: ['content.js'],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: true,
    },
  ]);
}

/**
 * Match patterns for the remembered origins. Only http(s) origins are usable
 * as patterns; anything else is skipped instead of failing the registration.
 *
 * @param {Record<string, number>} sites
 * @returns {string[]}
 */
function sitePatterns(sites) {
  const patterns = [];
  for (const origin of Object.keys(sites)) {
    try {
      const url = new URL(origin);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      patterns.push(`${url.origin}/*`);
    } catch {
      // A malformed key must not break the whole registration.
    }
  }
  return patterns.slice(0, 100);
}

/**
 * Injects into the tabs that are already open: a dynamic registration only
 * applies to pages loaded after it was made.
 *
 * @returns {Promise<number>} number of tabs that accepted the script
 */
async function armOpenTabs() {
  const settings = await loadSettings();
  if (!settings.auto) return 0;
  const tabs = await chrome.tabs.query({});
  const results = await Promise.all(
    tabs
      .filter((tab) => typeof tab.id === 'number' && !UNSCRIPTABLE.test(tab.url ?? ''))
      .map((tab) =>
        chrome.scripting
          .executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content.js'] })
          .then(() => tab.id)
          .catch(() => null),
      ),
  );
  return results.filter((id) => id !== null).length;
}
