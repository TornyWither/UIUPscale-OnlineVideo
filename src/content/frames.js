/**
 * Cross-frame helpers. On top-margin-host sites (anime, movies) the player
 * usually lives in a same-origin iframe, so a content script injected into
 * the top document alone sees no <video> at all. We inject into every frame
 * of the tab and let the frames talk to each other directly:
 *
 * - every frame announces itself (its size and whether it shows a video);
 * - the top frame tells the frame that best matches the user's click where
 *   the iframe sits on the screen, so the video there can be focused and its
 *   canvas clipped to the visible part;
 * - a frame that closes needs to release its WebGL context while its parent
 *   is still reachable.
 */

export const FRAME_CHANNEL = 'lite-upscale-frame-v1';
export const ANNOUNCE_MS = 1500;
export const LOOKUP_MS = 600;

/** Where a point of a sub-frame lands in the enclosing document. */
export function toDocument({ x, y }, scrollX = window.scrollX, scrollY = window.scrollY) {
  return { x: x + scrollX, y: y + scrollY };
}

/**
 * The visible part of a video, in the coordinates of its own frame.
 * `bounds` is in the enclosing document's coordinates; the frame viewport
 * starts at the parent's scroll offset. When no bounds are known yet, the
 * frame's own viewport is assumed and the parent's scroll offset applied,
 * which is exact for a frame that is fully on screen.
 *
 * @param {{width:number,height:number}} video area of the video, frame coordinates
 * @param {{x:number,y:number,width:number,height:number}|null} bounds
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function visibleInFrame(video, bounds) {
  let scrollX = 0;
  let scrollY = 0;
  try {
    scrollX = window.parent.scrollX || 0;
    scrollY = window.parent.scrollY || 0;
  } catch {
    // Cross-origin parent: the frame cannot scroll its page anyway.
  }
  const frame = bounds
    ? {
        x: bounds.x - scrollX,
        y: bounds.y - scrollY,
        width: bounds.width,
        height: bounds.height,
      }
    : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const x = Math.max(0, frame.x);
  const y = Math.max(0, frame.y);
  const right = Math.min(video.width, frame.x + frame.width);
  const bottom = Math.min(video.height, frame.y + frame.height);
  if (right <= x || bottom <= y) return { x: 0, y: 0, width: 0, height: 0 };
  return { x, y, width: right - x, height: bottom - y };
}

/** @returns {{isTop:boolean, isSub:boolean}} */
export function frameRole() {
  let isTop = true;
  try {
    isTop = window.top === window;
  } catch {
    // Cross-origin ancestors are expected and fine.
  }
  return { isTop, isSub: !isTop };
}

/**
 * Announces the video of a sub-frame to the enclosing pages: the top frame
 * shows "video found in a frame" instead of "no video" and can focus it.
 *
 * @param {ReturnType<typeof createFrameBus>} bus
 * @param {HTMLVideoElement | null} video
 */
export function announceFrameVideo(bus, video) {
  if (!bus || !video) return;
  const rect = video.getBoundingClientRect();
  // In the parent's viewport coordinates, as the frame's own viewport is
  // aligned with the iframe box.
  const area = {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width: Math.max(0, Math.min(window.innerWidth, rect.right) - Math.max(0, rect.left)),
    height: Math.max(0, Math.min(window.innerHeight, rect.bottom) - Math.max(0, rect.top)),
  };
  bus.post({
    type: 'frame-announce',
    video: { playing: !video.paused && !video.ended },
    frame: { src: location.href },
    area,
  });
}

/**
 * A tiny, dependency-free broadcast between same-origin frames.
 *
 * @param {(message:{type:string,[key:string]:unknown}) => void} onMessage
 */
export function createFrameBus(onMessage) {
  const channel = new BroadcastChannel(FRAME_CHANNEL);
  channel.onmessage = (event) => {
    const message = event.data;
    if (message && typeof message.type === 'string') onMessage(message);
  };
  return {
    post(message) {
      try {
        channel.postMessage(message);
      } catch {
        // A message with a non-cloneable value is a bug, never fatal.
      }
    },
    close() {
      channel.onmessage = null;
      channel.close();
    },
  };
}

/**
 * Request that the enclosing page tells this frame where it is on screen,
 * in the parent's document coordinates. BroadcastChannel does not know who
 * sent a message, so the request carries a nonce and the area of the video:
 * only the answer to this frame's nonce is accepted.
 *
 * @param {ReturnType<typeof createFrameBus>} bus
 * @param {{width:number,height:number}|null} [area] area of a video in this frame
 */
export async function requestFrameBounds(bus, area = null) {
  if (!bus) return null;
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(FRAME_CHANNEL);
    const timer = setTimeout(() => {
      channel.close();
      resolve(null);
    }, LOOKUP_MS);
    channel.onmessage = (event) => {
      const message = event.data;
      if (message?.type === 'frame-bounds' && message.nonce === nonce) {
        clearTimeout(timer);
        channel.close();
        resolve(
          typeof message.x === 'number'
            ? { x: message.x, y: message.y, width: message.width, height: message.height }
            : null,
        );
      }
    };
    bus.post({ type: 'frame-where', nonce, area });
  });
}
