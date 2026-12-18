import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_UPSCALE_SCALE,
  computeUpscaleLayout,
  contentRect,
  identityIndividualTransforms,
  ownTranslation,
  transformTranslation,
  translateProperty,
} from '../../src/content/geometry.js';

test('contentRect follows object-fit and object-position', () => {
  const contain = contentRect('contain', 1920, 1080, 800, 800);
  assert.equal(contain.width, 800);
  assert.equal(contain.height, 450);
  assert.equal(contain.x, 0);
  assert.equal(contain.y, 175);

  const top = contentRect('contain', 1920, 1080, 800, 800, '50% 0%');
  assert.equal(top.y, 0);

  const cover = contentRect('cover', 1920, 1080, 800, 800);
  assert.ok(Math.abs(cover.width - 1422.2222) < 0.001);
  assert.equal(cover.height, 800);
  assert.ok(cover.x < 0);

  assert.deepEqual(contentRect('fill', 1920, 1080, 800, 600), {
    x: 0,
    y: 0,
    width: 800,
    height: 600,
  });

  const none = contentRect('none', 640, 360, 800, 600, '0% 100%');
  assert.deepEqual(none, { x: 0, y: 240, width: 640, height: 360 });
});

test('transformTranslation accepts pure translations only', () => {
  assert.deepEqual(transformTranslation('none'), { x: 0, y: 0 });
  assert.deepEqual(transformTranslation('matrix(1, 0, 0, 1, 12, -7)'), { x: 12, y: -7 });
  assert.equal(transformTranslation('matrix(1.2, 0, 0, 1, 0, 0)'), null);
  assert.equal(transformTranslation('matrix(1, 0.2, 0, 1, 0, 0)'), null);
  assert.equal(transformTranslation('matrix(0, 1, -1, 0, 0, 0)'), null);
  assert.deepEqual(
    transformTranslation('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 30, 40, 0, 1)'),
    { x: 30, y: 40 },
  );
  assert.equal(
    transformTranslation('matrix3d(2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)'),
    null,
  );
});

test('translateProperty resolves px and percentages', () => {
  assert.deepEqual(translateProperty('none', 100, 200), { x: 0, y: 0 });
  assert.deepEqual(translateProperty('10px -4px', 100, 200), { x: 10, y: -4 });
  assert.deepEqual(translateProperty('10% 50%', 100, 200), { x: 10, y: 100 });
  assert.deepEqual(translateProperty('10px', 100, 200), { x: 10, y: 0 });
  assert.equal(translateProperty('calc(10px + 1%) 0px', 100, 200), null);
});

test('individual transforms must be identity', () => {
  assert.equal(identityIndividualTransforms('none', 'none'), true);
  assert.equal(identityIndividualTransforms('1 1 1', 'none'), true);
  assert.equal(identityIndividualTransforms('1.5 1', 'none'), false);
  assert.equal(identityIndividualTransforms('none', '90deg'), false);
  assert.equal(identityIndividualTransforms('none', '0deg'), false);
});

test('ownTranslation combines matrix and translate property', () => {
  const style = {
    scale: 'none',
    rotate: 'none',
    transform: 'matrix(1, 0, 0, 1, 4, 5)',
    translate: '10px 20px',
  };
  assert.deepEqual(ownTranslation(style, 640, 360), { x: 14, y: 25 });
  assert.equal(ownTranslation({ ...style, transform: 'matrix(2, 0, 0, 2, 0, 0)' }, 640, 360), null);
});

test('computeUpscaleLayout refuses to upscale when not needed', () => {
  const result = computeUpscaleLayout({
    videoWidth: 1920,
    videoHeight: 1080,
    boxWidth: 1280,
    boxHeight: 720,
    objectFit: 'contain',
    objectPosition: '50% 50%',
    dpr: 1,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'not-needed');
  assert.equal(Number(result.detail), 0.67);
});

test('computeUpscaleLayout computes output pixels and caps the output side', () => {
  const result = computeUpscaleLayout({
    videoWidth: 960,
    videoHeight: 540,
    boxWidth: 1280,
    boxHeight: 720,
    objectFit: 'contain',
    objectPosition: '50% 50%',
    dpr: 2,
  });
  assert.equal(result.ok, true);
  assert.equal(result.outWidth, 2560);
  assert.equal(result.outHeight, 1440);
  assert.ok(result.scale > MIN_UPSCALE_SCALE);

  const capped = computeUpscaleLayout({
    videoWidth: 960,
    videoHeight: 540,
    boxWidth: 1280,
    boxHeight: 720,
    objectFit: 'contain',
    objectPosition: '50% 50%',
    dpr: 2,
    maxOutput: 1024,
  });
  assert.equal(capped.ok, true);
  assert.equal(capped.outWidth, 1024);
  assert.equal(capped.outHeight, 576);
});

test('computeUpscaleLayout supports the fullscreen contain layout', () => {
  const result = computeUpscaleLayout({
    videoWidth: 1920,
    videoHeight: 1080,
    boxWidth: 2560,
    boxHeight: 1440,
    dpr: 1,
    fullscreen: true,
    screenWidth: 2560,
    screenHeight: 1440,
  });
  assert.equal(result.ok, true);
  assert.equal(result.outWidth, 2560);
  assert.equal(result.outHeight, 1440);
  assert.equal(result.content.x, 0);
  assert.equal(result.content.y, 0);

  const square = computeUpscaleLayout({
    videoWidth: 960,
    videoHeight: 540,
    boxWidth: 1000,
    boxHeight: 1000,
    dpr: 1,
    fullscreen: true,
    screenWidth: 1000,
    screenHeight: 1000,
  });
  assert.equal(square.ok, true);
  assert.ok(Math.abs(square.content.width - 1000) < 1e-6);
  assert.equal(square.content.height, 562.5);
  assert.equal(square.content.y, 218.75);
});

test('computeUpscaleLayout caps the total output area', () => {
  const result = computeUpscaleLayout({
    videoWidth: 4096,
    videoHeight: 4096,
    boxWidth: 8192,
    boxHeight: 8192,
    dpr: 1,
    fullscreen: true,
    screenWidth: 8192,
    screenHeight: 8192,
  });
  assert.equal(result.ok, true);
  assert.equal(result.outWidth, 4096);
  assert.equal(result.outHeight, 4096);
  assert.ok(result.outWidth * result.outHeight <= 16_777_216);
});

test('computeUpscaleLayout rejects missing frames, hidden and tiny boxes', () => {
  assert.equal(
    computeUpscaleLayout({
      videoWidth: 0,
      videoHeight: 0,
      boxWidth: 1280,
      boxHeight: 720,
    }).code,
    'no-frame',
  );
  assert.equal(
    computeUpscaleLayout({
      videoWidth: 960,
      videoHeight: 540,
      boxWidth: 0,
      boxHeight: 0,
    }).code,
    'hidden',
  );
  assert.equal(
    computeUpscaleLayout({
      videoWidth: 960,
      videoHeight: 540,
      boxWidth: 100,
      boxHeight: 100,
    }).code,
    'too-small',
  );
});
