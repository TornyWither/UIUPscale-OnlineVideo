/**
 * Browsers refuse to upload frames of a cross-origin video that lacks CORS to
 * WebGL (SecurityError). Instead of giving up, the extension re-downloads the
 * same URL with `fetch(..., {mode: 'cors'})`; when the CDN answers with
 * `Access-Control-Allow-Origin` (many do), the bytes are served as a local
 * `blob:` URL, which is same-origin and can be drawn on the canvas.
 *
 * The copy is streamed into the blob, so it is also the only way to guarantee
 * that frame capture never taints the context while the user scrubs.
 */

export const BLOB_DELAY_MS = 1200;
export const PROBE_MAX_BYTES = 1024;

/**
 * Does the server allow cross-origin reads? Uses a small ranged GET (HEAD
 * often lacks CORS headers).
 *
 * @param {string} src
 * @returns {Promise<boolean>}
 */
export async function probeCors(src) {
  try {
    const response = await fetch(src, {
      mode: 'cors',
      credentials: 'omit',
      headers: { Range: `bytes=0-${PROBE_MAX_BYTES - 1}` },
    });
    // Any CORS-enabled response that is not an error counts; the body is dropped.
    response.body?.cancel?.().catch(() => {});
    return response.status < 400 || response.status === 206;
  } catch {
    return false;
  }
}

/**
 * Download `url` into a Blob and return its object URL. The download is
 * streamed; `signal` aborts it.
 *
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @param {(loaded:number, total:number) => void} [onProgress]
 * @returns {Promise<string>}
 */
export async function downloadBlob(url, signal, onProgress) {
  const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal });
  if (!response.ok && response.status !== 206) {
    throw new Error(`HTTP ${response.status}`);
  }
  const total = Number(response.headers.get('content-length')) || 0;
  const type = response.headers.get('content-type') || 'video/mp4';
  let blob;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, total);
    }
    blob = new Blob(chunks, { type });
  } else {
    blob = await response.blob();
  }
  return URL.createObjectURL(blob);
}

/**
 * Replaces a video's CORS-less source with a local blob copy.
 *
 * @param {HTMLVideoElement} video
 * @param {{signal?:AbortSignal, onEnded?:() => void}} options
 */
export class BlobSource {
  constructor(video, { signal, onEnded } = {}) {
    this.video = video;
    this.onEnded = onEnded;
    this.objectUrl = null;
    this.active = false;
    this.signal = signal;
    this.loop = null;
  }

  /**
   * Start the hand-off. Keeps playback position and paused state.
   *
   * @param {string} url
   */
  async adopt(url) {
    if (this.active) return;
    const video = this.video;
    const position = video.currentTime;
    const wasPlaying = !video.paused && !video.ended;
    const objectUrl = await downloadBlob(url, this.signal);
    if (this.signal?.aborted || !video.isConnected) {
      URL.revokeObjectURL(objectUrl);
      return;
    }

    this.objectUrl = objectUrl;
    this.active = true;
    video.crossOrigin = 'anonymous';
    video.src = objectUrl;
    video.load();

    // Restore the position as soon as a frame is available.
    const restore = () => {
      if (this.disposed) return;
      video.removeEventListener('loadedmetadata', restore);
      if (Number.isFinite(position) && position > 0) {
        try {
          video.currentTime = position;
        } catch {
          // Seeking a stream that is still loading is optional.
        }
      }
      if (wasPlaying) video.play().catch(() => {});
      this.onEnded?.();
    };
    video.addEventListener('loadedmetadata', restore, { once: true });
    // A local blob needs no extra buffering; notify the session reasonably soon anyway.
    video.addEventListener('loadeddata', () => this.onEnded?.(), { once: true });
  }

  dispose() {
    this.disposed = true;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.loop?.stop();
    this.loop = null;
  }
}
