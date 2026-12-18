/**
 * Per-site memory: "I want the upscale on this site".
 *
 * A page can lose its <video> for reasons the user did not ask for — the site
 * removes it while the tab is in the background, an ad replaces the player, a
 * quality switch rebuilds it. Rather than forgetting the choice, the extension
 * remembers it per origin and restores the session when the video is back, and
 * also on the next visit to the same site.
 *
 * Only the origin is stored (never the full URL), the list is capped, and it
 * lives in `chrome.storage.local` next to the settings.
 */
export const SITES_KEY = 'sites';

/** Newest first; older entries are dropped. */
const MAX_SITES = 100;

/** @returns {string} origin of the current page, or '' when unavailable */
export function currentOrigin() {
  try {
    return location.origin && location.origin !== 'null' ? location.origin : '';
  } catch {
    return '';
  }
}

/**
 * @param {chrome.storage.StorageArea} [storage]
 * @returns {Promise<Record<string, number>>} origin → last change timestamp
 */
/** chrome.storage.local, or null where it is not available (tests, pages). */
function defaultStorage() {
  try {
    return globalThis.chrome?.storage?.local ?? null;
  } catch {
    return null;
  }
}

export async function loadSites(storage = defaultStorage()) {
  if (!storage) return {};
  try {
    const stored = await storage.get(SITES_KEY);
    const sites = stored?.[SITES_KEY];
    return sites && typeof sites === 'object' ? sites : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} origin
 * @param {chrome.storage.StorageArea} [storage]
 * @returns {Promise<boolean>}
 */
export async function isSiteEnabled(origin, storage = defaultStorage()) {
  if (!origin) return false;
  const sites = await loadSites(storage);
  return typeof sites[origin] === 'number';
}

/**
 * Remembers (or forgets) the choice for one origin.
 *
 * @param {string} origin
 * @param {boolean} enabled
 * @param {chrome.storage.StorageArea} [storage]
 */
export async function setSiteEnabled(origin, enabled, storage = defaultStorage()) {
  if (!origin || !storage) return;
  const sites = await loadSites(storage);
  if (enabled) {
    sites[origin] = Date.now();
  } else {
    delete sites[origin];
  }
  const entries = Object.entries(sites)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_SITES);
  try {
    await storage.set({ [SITES_KEY]: Object.fromEntries(entries) });
  } catch {
    // Storage can be unavailable in rare policy configurations; the current
    // page still works with the in-memory state.
  }
}
