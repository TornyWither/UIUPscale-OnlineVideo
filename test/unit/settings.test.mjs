import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  loadAutoEnabled,
  SETTINGS_KEY,
  loadSettings,
  normalizeSettings,
  saveSettings,
} from '../../src/shared/settings.js';
import { MODE_LADDERS } from '../../src/core/modes.js';

test('normalizeSettings keeps valid values and repairs invalid ones', () => {
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings({ mode: 'bicubic', sharpness: 40 }), {
    mode: 'bicubic',
    sharpness: 40,
    auto: false,
  });
  assert.deepEqual(normalizeSettings({ mode: 'neural', sharpness: 40, auto: true }), {
    mode: 'neural',
    sharpness: 40,
    auto: true,
  });
  assert.equal(normalizeSettings({ auto: 'yes' }).auto, false);
  assert.deepEqual(normalizeSettings({ mode: 'anime', sharpness: 85 }), {
    mode: 'anime',
    sharpness: 85,
    auto: false,
  });
  assert.deepEqual(normalizeSettings({ mode: 'nope', sharpness: -10 }), {
    mode: 'fsr',
    sharpness: 0,
    auto: false,
  });
  assert.deepEqual(normalizeSettings({ mode: 'fsr', sharpness: 999 }), {
    mode: 'fsr',
    sharpness: 100,
    auto: false,
  });
  // The slider moves in steps of five.
  assert.equal(normalizeSettings({ mode: 'fsr', sharpness: 87 }).sharpness, 85);
  assert.equal(normalizeSettings({ mode: 'fsr', sharpness: 88 }).sharpness, 90);
});

test('loadSettings and saveSettings use the storage area and normalize', async () => {
  const data = {};
  const storage = {
    async get(key) {
      return { [key]: data[key] };
    },
    async set(values) {
      Object.assign(data, values);
    },
  };

  assert.deepEqual(await loadSettings(storage), { ...DEFAULT_SETTINGS });
  const saved = await saveSettings({ mode: 'bicubic', sharpness: 73 }, storage);
  assert.deepEqual(saved, { mode: 'bicubic', sharpness: 75, auto: false });
  const autoSaved = await saveSettings({ mode: 'neural-plus', sharpness: 60, auto: true }, storage);
  assert.deepEqual(autoSaved, { mode: 'neural-plus', sharpness: 60, auto: true });
  assert.equal(data.auto, true);
  assert.equal(await loadAutoEnabled(storage), true);
  assert.deepEqual(await loadSettings(storage), autoSaved);
  assert.ok(SETTINGS_KEY in data);

  const broken = {
    async get() {
      throw new Error('storage unavailable');
    },
  };
  assert.deepEqual(await loadSettings(broken), { ...DEFAULT_SETTINGS });
});

test('mode ladders go from the preferred mode to bilinear', () => {
  assert.deepEqual(MODE_LADDERS.fsr, ['fsr', 'bicubic', 'bilinear']);
  assert.deepEqual(MODE_LADDERS.bicubic, ['bicubic', 'bilinear']);
  assert.deepEqual(MODE_LADDERS.anime, ['anime', 'fsr', 'bicubic', 'bilinear']);
  assert.deepEqual(MODE_LADDERS.neural, ['neural', 'fsr', 'bicubic', 'bilinear']);
  assert.deepEqual(MODE_LADDERS['neural-plus'][1], 'neural');
});
