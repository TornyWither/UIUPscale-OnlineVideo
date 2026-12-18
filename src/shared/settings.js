import { QUALITY_MODES, DEFAULT_SHARPNESS } from '../core/modes.js';

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'fsr',
  sharpness: DEFAULT_SHARPNESS,
  /** Apply to videos on every page as they appear, without a click each time. */
  auto: false,
});

/** Storage key of the automatic-mode switch (read by the background worker). */
export const AUTO_KEY = 'auto';

/**
 * Keep stored settings safe after an update or manual edit.
 *
 * @param {unknown} value
 * @returns {{mode:string, sharpness:number, auto:boolean}}
 */
export function normalizeSettings(value) {
  const source = value && typeof value === 'object' ? value : {};
  const mode = QUALITY_MODES.includes(source.mode) ? source.mode : DEFAULT_SETTINGS.mode;
  const rawSharpness = Number(source.sharpness);
  const sharpness = Number.isFinite(rawSharpness)
    ? Math.max(0, Math.min(100, Math.round(rawSharpness / 5) * 5))
    : DEFAULT_SETTINGS.sharpness;
  return { mode, sharpness, auto: source.auto === true };
}

/**
 * @param {chrome.storage.StorageArea} [storage]
 */
/** chrome.storage.local, or null where it is not available (tests, pages). */
function defaultStorage() {
  try {
    return globalThis.chrome?.storage?.local ?? null;
  } catch {
    return null;
  }
}

export async function loadSettings(storage = defaultStorage()) {
  if (!storage) return { ...DEFAULT_SETTINGS };
  try {
    const stored = await storage.get(SETTINGS_KEY);
    return normalizeSettings(stored?.[SETTINGS_KEY]);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * @param {{mode?:string, sharpness?:number}} value
 * @param {chrome.storage.StorageArea} [storage]
 */
export async function saveSettings(value, storage = defaultStorage()) {
  const settings = normalizeSettings(value);
  if (!storage) return settings;
  await storage.set({ [SETTINGS_KEY]: settings, [AUTO_KEY]: settings.auto });
  return settings;
}

/**
 * The background worker only needs the switch, mirrored under its own key.
 *
 * @param {chrome.storage.StorageArea} [storage]
 */
export async function loadAutoEnabled(storage = defaultStorage()) {
  if (!storage) return false;
  try {
    const stored = await storage.get(AUTO_KEY);
    if (stored && AUTO_KEY in stored) return stored[AUTO_KEY] === true;
    const nested = await storage.get(SETTINGS_KEY);
    return nested?.[SETTINGS_KEY]?.auto === true;
  } catch {
    return false;
  }
}
