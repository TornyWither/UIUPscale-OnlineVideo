/**
 * Geometry helpers for aligning the overlay with the video picture. Most of the
 * `contentRect` logic is adapted from Sharpview (MIT); see THIRD_PARTY_NOTICES.md.
 */

/** Videos below this size (CSS px) are previews, ads or trackers. */
export const MIN_VIDEO_BOX = 128;

/**
 * Minimum ratio between the video's physical display pixels and its source
 * pixels before upscaling is worth starting. Avoids spending GPU time on
 * videos that are already shown at (or below) their native resolution.
 */
export const MIN_UPSCALE_SCALE = 1.03;

/** Upper bound for an output side. Keeps memory and GPU time predictable. */
export const MAX_OUTPUT_SIDE = 8192;

/**
 * Upper bound for the total output area. A 8192×8192 canvas plus its RCAS
 * target would cost hundreds of megabytes of VRAM, which contradicts the
 * extension's lightweight goal.
 */
export const MAX_OUTPUT_PIXELS = 16_777_216;

/**
 * Rectangle of a `<video>`'s picture relative to its box, following
 * `object-fit` and `object-position` (computed value, e.g. "50% 50%").
 * With cover/none it can extend beyond the box.
 *
 * @param {string} objectFit
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} boxW
 * @param {number} boxH
 * @param {string} [objectPosition]
 * @returns {{x:number,y:number,width:number,height:number}}
 */
export function contentRect(objectFit, srcW, srcH, boxW, boxH, objectPosition = '50% 50%') {
  let width;
  let height;
  switch (objectFit) {
    case 'fill':
      return { x: 0, y: 0, width: boxW, height: boxH };
    case 'cover': {
      const s = Math.max(boxW / srcW, boxH / srcH);
      width = srcW * s;
      height = srcH * s;
      break;
    }
    case 'none':
      width = srcW;
      height = srcH;
      break;
    case 'scale-down': {
      const s = Math.min(1, boxW / srcW, boxH / srcH);
      width = srcW * s;
      height = srcH * s;
      break;
    }
    default: {
      // contain, the default for <video>
      const s = Math.min(boxW / srcW, boxH / srcH);
      width = srcW * s;
      height = srcH * s;
    }
  }
  const [x, y] = objectOffset(objectPosition, boxW - width, boxH - height);
  return { x, y, width, height };
}

/**
 * @param {string} value
 * @param {number} freeX
 * @param {number} freeY
 * @returns {[number, number]}
 */
function objectOffset(value, freeX, freeY) {
  const parts = value.trim().split(/\s+/);
  const axis = (token, free) => {
    const m = parts.length === 2 ? /^(-?\d*\.?\d+)(px|%)$/.exec(token) : null;
    if (!m) return free / 2;
    const n = Number(m[1]);
    return m[2] === '%' ? (free * n) / 100 : n;
  };
  return [axis(parts[0], freeX), axis(parts[1] ?? '', freeY)];
}

/**
 * Translation from the CSS `transform` matrix, but only when the matrix has no
 * rotation, skew or scale. Returns null for anything the browser overlay
 * cannot follow exactly.
 *
 * @param {string} transform computed `transform`
 * @returns {{x:number,y:number}|null}
 */
export function transformTranslation(transform) {
  if (!transform || transform === 'none') return { x: 0, y: 0 };

  const matrix = /^matrix\(([^)]+)\)$/.exec(transform);
  if (matrix) {
    const v = matrix[1].split(',').map(Number);
    if (v.length !== 6 || v.some((n) => !Number.isFinite(n))) return null;
    const [a, b, c, d, tx, ty] = v;
    if (Math.abs(a - 1) > 1e-4 || Math.abs(d - 1) > 1e-4) return null;
    if (Math.abs(b) > 1e-4 || Math.abs(c) > 1e-4) return null;
    return { x: tx, y: ty };
  }

  const matrix3d = /^matrix3d\(([^)]+)\)$/.exec(transform);
  if (matrix3d) {
    const v = matrix3d[1].split(',').map(Number);
    if (v.length !== 16 || v.some((n) => !Number.isFinite(n))) return null;
    // Column-major 4x4. Pure translation means an identity linear part and
    // no perspective, with tx/ty in the last column.
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (let i = 0; i < 16; i++) {
      if (i === 12 || i === 13) continue;
      if (Math.abs(v[i] - identity[i]) > 1e-4) return null;
    }
    return { x: v[12], y: v[13] };
  }

  return null;
}

/**
 * Translation from the individual `translate` property, in px. Supports the
 * computed forms "none", "10px 20px", "10% 0px" and a three-value form with
 * a zero Z component.
 *
 * @param {string} translate
 * @param {number} boxW
 * @param {number} boxH
 * @returns {{x:number,y:number}|null}
 */
export function translateProperty(translate, boxW, boxH) {
  if (!translate || translate === 'none') return { x: 0, y: 0 };
  const parts = translate.trim().split(/\s+/);
  if (parts.length < 1 || parts.length > 3) return null;
  if (parts.length === 3) {
    const z = /^(-?\d*\.?\d+)(px|%)$/.exec(parts[2]);
    if (!z || Math.abs(Number(z[1])) > 1e-4) return null;
  }

  const parse = (token, size) => {
    const m = /^(-?\d*\.?\d+)(px|%)$/.exec(token);
    if (!m) return NaN;
    const n = Number(m[1]);
    return m[2] === '%' ? (size * n) / 100 : n;
  };
  const x = parse(parts[0], boxW);
  const y = parts[1] ? parse(parts[1], boxH) : 0;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/**
 * Whether individual `scale` and `rotate` properties are identity.
 *
 * @param {string} scale computed `scale`
 * @param {string} rotate computed `rotate`
 */
export function identityIndividualTransforms(scale, rotate) {
  if (scale && scale !== 'none') {
    const nums = scale
      .trim()
      .split(/\s+/)
      .map((s) => (s.endsWith('%') ? Number(s.slice(0, -1)) / 100 : Number(s)));
    if (nums.length < 1 || nums.length > 3) return false;
    if (nums.some((n) => !Number.isFinite(n) || Math.abs(n - 1) > 1e-4)) return false;
  }
  if (rotate && rotate !== 'none') return false;
  return true;
}

/**
 * The video's own 2D translation, or null if it has a transform the overlay
 * cannot follow (rotation, skew, perspective, scale).
 *
 * @param {CSSStyleDeclaration} style
 * @param {number} boxW
 * @param {number} boxH
 * @returns {{x:number,y:number}|null}
 */
export function ownTranslation(style, boxW, boxH) {
  if (!identityIndividualTransforms(style.scale, style.rotate)) return null;
  const matrix = transformTranslation(style.transform);
  if (!matrix) return null;
  const translate = translateProperty(style.translate, boxW, boxH);
  if (!translate) return null;
  return { x: matrix.x + translate.x, y: matrix.y + translate.y };
}

/**
 * Pure layout math for an active video overlay.
 *
 * @param {object} input
 * @param {number} input.videoWidth source frame width
 * @param {number} input.videoHeight source frame height
 * @param {number} input.boxWidth video clientWidth
 * @param {number} input.boxHeight video clientHeight
 * @param {string} input.objectFit
 * @param {string} input.objectPosition
 * @param {number} input.dpr
 * @param {boolean} [input.fullscreen] use the whole screen with object-fit: contain
 * @param {number} [input.screenWidth] CSS px, fullscreen only
 * @param {number} [input.screenHeight] CSS px, fullscreen only
 * @param {number} [input.minScale]
 * @param {number} [input.maxOutput]
 * @param {number} [input.maxPixels]
 * @returns {{
 *   ok: true,
 *   content: {x:number,y:number,width:number,height:number},
 *   boxWidth: number,
 *   boxHeight: number,
 *   scale: number,
 *   outWidth: number,
 *   outHeight: number
 * } | {ok: false, code: string, detail?: string}}
 */
export function computeUpscaleLayout(input) {
  const {
    videoWidth,
    videoHeight,
    boxWidth,
    boxHeight,
    objectFit = 'contain',
    objectPosition = '50% 50%',
    dpr = 1,
    fullscreen = false,
    screenWidth = 0,
    screenHeight = 0,
    minScale = MIN_UPSCALE_SCALE,
    maxOutput = MAX_OUTPUT_SIDE,
    maxPixels = MAX_OUTPUT_PIXELS,
  } = input;

  if (!videoWidth || !videoHeight) return { ok: false, code: 'no-frame' };
  if (!boxWidth || !boxHeight) return { ok: false, code: 'hidden' };

  const width = fullscreen ? screenWidth : boxWidth;
  const height = fullscreen ? screenHeight : boxHeight;
  if (width < MIN_VIDEO_BOX || height < MIN_VIDEO_BOX) {
    return { ok: false, code: 'too-small' };
  }

  const content = fullscreen
    ? contentRect('contain', videoWidth, videoHeight, width, height, '50% 50%')
    : contentRect(objectFit, videoWidth, videoHeight, width, height, objectPosition);

  const physicalW = content.width * dpr;
  const physicalH = content.height * dpr;
  const scale = Math.min(physicalW / videoWidth, physicalH / videoHeight);
  if (scale < minScale) {
    return { ok: false, code: 'not-needed', detail: scale.toFixed(2) };
  }

  let outWidth = Math.max(1, Math.round(physicalW));
  let outHeight = Math.max(1, Math.round(physicalH));
  const fit = Math.min(
    1,
    maxOutput / outWidth,
    maxOutput / outHeight,
    Math.sqrt(maxPixels / (outWidth * outHeight)),
  );
  if (fit < 1) {
    outWidth = Math.max(1, Math.floor(outWidth * fit));
    outHeight = Math.max(1, Math.floor(outHeight * fit));
  }

  return {
    ok: true,
    content,
    boxWidth: width,
    boxHeight: height,
    scale,
    outWidth,
    outHeight,
  };
}
