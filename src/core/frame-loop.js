/**
 * Calls `onFrame` for every new presented video frame. Unlike a polling
 * animation loop this costs nothing while the video is paused, buffering or
 * off screen: the browser simply does not deliver callbacks.
 */
export class FrameLoop {
  /**
   * @param {HTMLVideoElement} video
   * @param {() => void} onFrame
   */
  constructor(video, onFrame) {
    this.video = video;
    this.onFrame = onFrame;
    this.running = false;
    this.pending = false;
    this.frameId = 0;

    this.onPlay = () => {
      if (this.running) this.schedule();
    };
    this.onPause = () => {
      this.cancel();
    };
    this.onSeeked = () => {
      if (this.running) this.onFrame();
    };
    this.onSourceReady = () => {
      if (this.running && this.video.paused) this.onFrame();
    };
    this.tick = () => {
      this.pending = false;
      this.frameId = 0;
      if (!this.running) return;
      this.onFrame();
      this.schedule();
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    const video = this.video;
    video.addEventListener('play', this.onPlay);
    video.addEventListener('pause', this.onPause);
    video.addEventListener('seeked', this.onSeeked);
    video.addEventListener('loadeddata', this.onSourceReady);
    if (!video.paused) this.schedule();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    const video = this.video;
    video.removeEventListener('play', this.onPlay);
    video.removeEventListener('pause', this.onPause);
    video.removeEventListener('seeked', this.onSeeked);
    video.removeEventListener('loadeddata', this.onSourceReady);
    this.cancel();
  }

  schedule() {
    if (!this.running || this.pending) return;
    const video = this.video;
    if (video.paused || video.ended) return;
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    this.pending = true;
    this.frameId = video.requestVideoFrameCallback(this.tick);
  }

  cancel() {
    if (this.pending && this.frameId) {
      try {
        this.video.cancelVideoFrameCallback(this.frameId);
      } catch {
        // Some implementations do not expose cancelVideoFrameCallback.
      }
    }
    this.pending = false;
    this.frameId = 0;
  }
}
