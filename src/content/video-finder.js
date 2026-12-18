import { MIN_VIDEO_BOX } from './geometry.js';
import { visibleArea } from './measure.js';

/**
 * Collect every <video> in the page, including open shadow roots. Only the
 * top document is scanned: injecting into cross-origin frames would require
 * broad host permissions, which this extension deliberately avoids.
 *
 * @param {Document} [doc]
 * @returns {HTMLVideoElement[]}
 */
export function findVideos(doc = document) {
  const videos = new Set();
  const roots = [doc];
  while (roots.length) {
    const root = roots.pop();
    for (const el of root.querySelectorAll('*')) {
      if (el.localName === 'video') videos.add(/** @type {HTMLVideoElement} */ (el));
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  return [...videos];
}

/**
 * Scores one video. null for hidden, zero-sized and tiny previews.
 *
 * @param {HTMLVideoElement} video
 * @param {Window} [win]
 * @returns {{video: HTMLVideoElement, score: number, playing: boolean, visibleArea: number} | null}
 */
export function scoreVideo(video, win = window) {
  const style = win.getComputedStyle(video);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return null;
  if (Number(style.opacity) < 0.05) return null;
  const boxW = video.clientWidth;
  const boxH = video.clientHeight;
  if (boxW < MIN_VIDEO_BOX || boxH < MIN_VIDEO_BOX) return null;
  const area = visibleArea(video, win);
  const visibleSize = area.width * area.height;
  const ready = video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
  const playing = !video.paused && !video.ended;
  // Loading is normal on players that build the <video> on demand, so it
  // only discounts the score a little.
  const score = (visibleSize + 1) * (ready ? 1 : 0.3) * (playing ? 4 : 1);
  return { video, score, playing, visibleArea: visibleSize };
}

/**
 * Best video for a click on a specific iframe: the playing video closest to
 * the player box, else the largest one inside it.
 *
 * @param {{x:number,y:number,width:number,height:number}|null} bounds frame bounds on the page
 * @param {Document} [doc]
 * @returns {ReturnType<typeof scoreVideo>}
 */
export function rankVideosInFrame(bounds, doc = document) {
  const ranked = rankVideos(doc);
  if (!bounds || !ranked.length) return ranked[0] ?? null;
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  let nearest = null;
  for (const entry of ranked) {
    if (!entry.playing || entry.visibleArea <= 0) continue;
    const rect = entry.video.getBoundingClientRect();
    const dx = bounds.x + rect.left + rect.width / 2 - center.x;
    const dy = bounds.y + rect.top + rect.height / 2 - center.y;
    const distance = Math.hypot(dx, dy);
    if (!nearest || distance < nearest.distance) nearest = { entry, distance };
  }
  return nearest?.entry ?? ranked[0];
}

/**
 * Visible videos sorted by how likely they are to be the one the user is
 * watching. Prefers videos that are playing and take up more of the viewport.
 *
 * @param {Document} [doc]
 * @returns {{video: HTMLVideoElement, score: number, playing: boolean, visibleArea: number}[]}
 */
export function rankVideos(doc = document) {
  const ranked = [];
  let largest = null;

  for (const video of findVideos(doc)) {
    const entry = scoreVideo(video);
    if (!entry) continue;
    ranked.push(entry);
    if (!largest || entry.visibleArea > largest.visibleArea) largest = entry;
  }

  ranked.sort((a, b) => b.score - a.score);
  // Keep the largest video even if another one is playing so the popup can
  // explain what is missing instead of showing "no video".
  ranked.largest = largest;
  return ranked;
}
