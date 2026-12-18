import { computeUpscaleLayout, ownTranslation, MAX_OUTPUT_SIDE } from './geometry.js';

/** Sub-frames: where the frame sits inside the enclosing page (document coordinates). */
let subFrameOffset = null;

/**
 * Called by the content script of a sub-frame with the offset of the iframe
 * inside its parent document, so visibility and geometry cross the boundary.
 *
 * @param {{x:number,y:number}|null} offset
 */
export function setSubFrameOffset(offset) {
  subFrameOffset = offset && Number.isFinite(offset.x) && Number.isFinite(offset.y) ? offset : null;
}

/**
 * Intersection of the video's box with the visible area of its frame, in the
 * frame's own viewport coordinates. Inside a sub-frame this accounts for the
 * iframe's position on the enclosing page.
 *
 * @param {HTMLVideoElement} video
 * @param {Window} win
 * @returns {{x:number,y:number,width:number,height:number}}
 */
export function visibleArea(video, win) {
  const rect = video.getBoundingClientRect();
  if (!subFrameOffset) {
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    return {
      x,
      y,
      width: Math.max(0, Math.min(win.innerWidth, rect.right) - x),
      height: Math.max(0, Math.min(win.innerHeight, rect.bottom) - y),
    };
  }
  let scrollX = 0;
  let scrollY = 0;
  try {
    scrollX = win.parent.scrollX || 0;
    scrollY = win.parent.scrollY || 0;
  } catch {
    // Cross-origin parent: fall back to the whole frame.
  }
  // subFrameOffset is in the parent's document coordinates; the frame's
  // viewport starts at the parent's scroll offset.
  const frameX = subFrameOffset.x - scrollX;
  const frameY = subFrameOffset.y - scrollY;
  const left = Math.max(rect.left, frameX);
  const top = Math.max(rect.top, frameY);
  const right = Math.min(rect.right, frameX + win.innerWidth);
  const bottom = Math.min(rect.bottom, frameY + win.innerHeight);
  return {
    x: Math.max(0, left),
    y: Math.max(0, top),
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/** Whether the video's visible part is inside the enclosing page's viewport. */
export function isOnScreen(video, win) {
  const area = visibleArea(video, win);
  return area.width > 0 && area.height > 0;
}

/**
 * Evaluate whether a video can be upscaled right now and compute the overlay
 * geometry. Pure DOM reads; no WebGL objects are created.
 *
 * @param {HTMLVideoElement} video
 * @param {{maxOutput?: number, maxSource?: number}} [options]
 * @returns {{
 *   ok: true,
 *   hidden?: boolean,
 *   style: CSSStyleDeclaration,
 *   dpr: number,
 *   layout: {content:{x:number,y:number,width:number,height:number},outWidth:number,outHeight:number,scale:number,boxWidth:number,boxHeight:number},
 *   geometry: {position:string,left:number,top:number,width:number,height:number,zIndex:string}
 * } | {ok:false,code:string,detail?:string,fatal?:boolean}}
 */
export function inspectVideo(video, { maxOutput = MAX_OUTPUT_SIDE, maxSource = Infinity } = {}) {
  const doc = video.ownerDocument;
  const win = doc.defaultView;
  if (!win) return { ok: false, code: 'removed' };
  if (!video.isConnected) return { ok: false, code: 'removed' };
  if (doc.fullscreenElement === video) return { ok: false, code: 'fullscreen-video' };
  if (video.mediaKeys || video.webkitKeys) {
    return { ok: false, code: 'drm', fatal: true };
  }

  const style = win.getComputedStyle(video);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
    return { ok: false, code: 'hidden' };
  }
  if (Number(style.opacity) < 0.05) return { ok: false, code: 'hidden' };
  if (style.position === 'sticky') return { ok: false, code: 'position' };

  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    return { ok: false, code: 'no-frame' };
  }
  if (video.videoWidth > maxSource || video.videoHeight > maxSource) {
    return {
      ok: false,
      code: 'source-too-large',
      detail: `${video.videoWidth}×${video.videoHeight} > ${maxSource}`,
      fatal: true,
    };
  }

  const boxWidth = video.clientWidth;
  const boxHeight = video.clientHeight;
  if (!boxWidth || !boxHeight) return { ok: false, code: 'hidden' };

  const translation = ownTranslation(style, boxWidth, boxHeight);
  if (!translation) return { ok: false, code: 'transform' };

  const dpr = win.devicePixelRatio || 1;
  // In an iframe, a video below the frame's fold may still be on screen in
  // the page. Let the session render it there, but do not keep a context for
  // a video that is off screen everywhere.
  const offScreen = !isOnScreen(video, win);
  const layout = computeUpscaleLayout({
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    boxWidth,
    boxHeight,
    objectFit: style.objectFit,
    objectPosition: style.objectPosition,
    dpr,
    maxOutput,
  });
  if (!layout.ok) return layout;

  const zIndex = style.zIndex === 'auto' ? '' : style.zIndex;
  const fixed = style.position === 'fixed';
  let left;
  let top;
  if (fixed) {
    // The layout position of a fixed element is best read from the viewport.
    // Its own transform is already reflected in getBoundingClientRect().
    const rect = video.getBoundingClientRect();
    left = rect.left + video.clientLeft;
    top = rect.top + video.clientTop;
  } else {
    left = video.offsetLeft + video.clientLeft + translation.x;
    top = video.offsetTop + video.clientTop + translation.y;
  }

  return {
    ok: true,
    style,
    dpr,
    layout,
    geometry: {
      position: fixed ? 'fixed' : 'absolute',
      left,
      top,
      width: boxWidth,
      height: boxHeight,
      zIndex,
    },
  };
}
