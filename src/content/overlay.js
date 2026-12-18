/**
 * The overlay host sits directly after the <video>, in the same containing
 * block. It contains the WebGL canvas and, when the video originally used
 * browser-native controls, a small control bar. A shadow root keeps the
 * page's CSS out of our UI.
 */

const HOST_TAG = 'lite-upscale-overlay';

const ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zm6 0h4v14h-4z"/></svg>',
  volume: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm11.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zm-2.5-7v2.1a7 7 0 0 1 0 9.8V19a9 9 0 0 0 0-14z"/></svg>',
  muted: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm12.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v2H6v4H4V4zm10 0h6v6h-2V6h-4V4zM4 14h2v4h4v2H4v-6zm14 0h2v6h-6v-2h4v-4z"/></svg>',
  exitFullscreen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4V7h3V4h2zm6 0h2v3h3v2h-5V4zM4 15h5v5H7v-3H4v-2zm11 0h5v2h-3v3h-2v-5z"/></svg>',
};

const STYLE = `
  :host {
    box-sizing: border-box;
  }
  .canvas {
    position: absolute;
    display: block;
    margin: 0;
    padding: 0;
    border: 0;
    pointer-events: none;
    image-rendering: auto;
    background: transparent;
  }
  .bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    padding: 26px 10px 8px;
    color: #fff;
    font: 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    font-variant-numeric: tabular-nums;
    background: linear-gradient(to top, rgba(0, 0, 0, 0.82), rgba(0, 0, 0, 0.42) 55%, rgba(0, 0, 0, 0));
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition: opacity 0.14s ease, visibility 0.14s ease;
    user-select: none;
  }
  .bar.visible {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
  }
  .bar button {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .bar button:hover {
    background: rgba(255, 255, 255, 0.16);
  }
  .bar button:focus-visible,
  .bar input:focus-visible {
    outline: 2px solid #fff;
    outline-offset: 1px;
  }
  .bar svg {
    width: 20px;
    height: 20px;
    fill: currentColor;
    pointer-events: none;
  }
  .time {
    flex: 0 0 auto;
    white-space: nowrap;
    font-size: 11px;
    opacity: 0.95;
  }
  .seek {
    flex: 1 1 auto;
    min-width: 20px;
    height: 20px;
    margin: 0 2px;
    padding: 0;
    appearance: none;
    -webkit-appearance: none;
    background: transparent;
    cursor: pointer;
  }
  .seek::-webkit-slider-runnable-track {
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.35);
  }
  .seek::-webkit-slider-thumb {
    appearance: none;
    -webkit-appearance: none;
    width: 12px;
    height: 12px;
    margin-top: -4px;
    border: 0;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
  }
  .seek:disabled {
    cursor: default;
    opacity: 0.35;
  }
`;

export class Overlay {
  /**
   * @param {object} callbacks
   * @param {() => void} callbacks.onTogglePlay
   * @param {(time:number) => void} callbacks.onSeek
   * @param {() => void} callbacks.onToggleMute
   * @param {() => void} callbacks.onToggleFullscreen
   * @param {() => void} callbacks.onControlInteraction
   * @param {() => void} callbacks.onControlLeave
   */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.host = document.createElement(HOST_TAG);
    this.host.dataset.liteUpscale = '';
    this.root = this.host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = STYLE;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'canvas';
    this.canvas.dataset.liteUpscale = '';
    this.canvas.width = 1;
    this.canvas.height = 1;

    this.bar = document.createElement('div');
    this.bar.className = 'bar';
    this.bar.setAttribute('aria-hidden', 'true');
    this.bar.innerHTML = `
      <button class="play" type="button" aria-label="Воспроизвести" title="Воспроизвести">${ICONS.play}</button>
      <span class="time"><span class="cur">0:00</span> / <span class="dur">0:00</span></span>
      <input class="seek" type="range" min="0" max="1" step="0.01" value="0" aria-label="Перемотка">
      <button class="mute" type="button" aria-label="Выключить звук" title="Выключить звук">${ICONS.volume}</button>
      <button class="fullscreen" type="button" aria-label="Во весь экран" title="Во весь экран">${ICONS.fullscreen}</button>
    `;

    this.playButton = this.bar.querySelector('.play');
    this.timeCurrent = this.bar.querySelector('.cur');
    this.timeDuration = this.bar.querySelector('.dur');
    this.seek = this.bar.querySelector('.seek');
    this.muteButton = this.bar.querySelector('.mute');
    this.fullscreenButton = this.bar.querySelector('.fullscreen');

    this.root.append(style, this.canvas, this.bar);

    /** Set in a sub-frame: drawing position is relative to the iframe, not the document. */
    this.frameRelative = false;
    /** Visible part of the iframe on the page, set by the enclosing page in sub-frames. */
    this.frameClip = null;

    this.playing = false;
    this.controlsEnabled = false;
    this.controlsVisible = false;
    this.dragging = false;
    this.live = false;

    this.playButton.addEventListener('click', () => this.callbacks.onTogglePlay());
    this.muteButton.addEventListener('click', () => this.callbacks.onToggleMute());
    this.fullscreenButton.addEventListener('click', () => this.callbacks.onToggleFullscreen());
    this.seek.addEventListener('input', () => {
      if (this.live) return;
      this.callbacks.onSeek(Number(this.seek.value));
    });
    this.seek.addEventListener('pointerdown', (event) => {
      this.dragging = true;
      try {
        this.seek.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is a convenience, not required for seeking.
      }
      this.callbacks.onControlInteraction();
    });
    this.seek.addEventListener('pointerup', () => {
      this.dragging = false;
      this.callbacks.onControlLeave();
    });
    this.seek.addEventListener('pointercancel', () => {
      this.dragging = false;
      this.callbacks.onControlLeave();
    });
    this.bar.addEventListener('pointerenter', () => this.callbacks.onControlInteraction());
    this.bar.addEventListener('pointermove', () => this.callbacks.onControlInteraction());
    this.bar.addEventListener('pointerleave', () => this.callbacks.onControlLeave());
    this.bar.addEventListener('focusin', () => this.callbacks.onControlInteraction());
    this.bar.addEventListener('focusout', () => this.callbacks.onControlLeave());
    for (const type of ['pointerdown', 'click', 'dblclick', 'touchstart']) {
      this.bar.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  /** Put the host right after the video (or put it back if the page moved it). */
  attach(video) {
    if (this.host.parentNode !== video.parentNode || this.host.previousElementSibling !== video) {
      video.after(this.host);
    }
  }

  detach() {
    this.host.remove();
  }

  /**
   * @param {{position:string,left:number,top:number,width:number,height:number,zIndex:string}} geometry
   */
  showNormal(geometry) {
    const s = this.host.style;
    setImportant(s, 'display', 'block');
    // In a sub-frame the video is positioned inside the frame's viewport, and
    // a fixed overlay can escape the frame. Stick to the frame's own box.
    setImportant(s, 'position', this.frameRelative ? 'absolute' : geometry.position);
    setImportant(s, 'left', `${geometry.left}px`);
    setImportant(s, 'top', `${geometry.top}px`);
    setImportant(s, 'width', `${geometry.width}px`);
    setImportant(s, 'height', `${geometry.height}px`);
    setImportant(s, 'z-index', geometry.zIndex || 'auto');
    setImportant(s, 'overflow', 'hidden');
    setImportant(s, 'margin', '0');
    setImportant(s, 'padding', '0');
    setImportant(s, 'border', '0');
    setImportant(s, 'background', 'transparent');
    setImportant(s, 'pointer-events', 'none');
    setImportant(s, 'transform', 'none');
    setImportant(s, 'box-sizing', 'content-box');
    setImportant(s, 'outline', 'none');
  }

  showFullscreen() {
    const s = this.host.style;
    setImportant(s, 'display', 'block');
    setImportant(s, 'position', 'fixed');
    setImportant(s, 'left', '0');
    setImportant(s, 'top', '0');
    setImportant(s, 'width', '100vw');
    setImportant(s, 'height', '100vh');
    setImportant(s, 'z-index', '2147483647');
    setImportant(s, 'overflow', 'hidden');
    setImportant(s, 'margin', '0');
    setImportant(s, 'padding', '0');
    setImportant(s, 'border', '0');
    setImportant(s, 'background', '#000');
    setImportant(s, 'pointer-events', 'auto');
    setImportant(s, 'transform', 'none');
    setImportant(s, 'box-sizing', 'border-box');
    setImportant(s, 'outline', 'none');
  }

  hide() {
    setImportant(this.host.style, 'display', 'none');
  }

  /**
   * Position the canvas inside the host. Coordinates are relative to the
   * video's box, in CSS pixels.
   *
   * @param {{x:number,y:number,width:number,height:number}} content
   */
  placeCanvas(content) {
    const s = this.canvas.style;
    setImportant(s, 'left', `${content.x}px`);
    setImportant(s, 'top', `${content.y}px`);
    setImportant(s, 'width', `${content.width}px`);
    setImportant(s, 'height', `${content.height}px`);
    setImportant(s, 'clip-path', this.canvasClip(content));
    setImportant(s, 'visibility', 'visible');
  }

  setOutputSize(width, height) {
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  /**
   * Clip the overlay to the part of this frame actually visible on the page
   * (the iframe may be scrolled or partly covered by the parent document).
   *
   * @param {{x:number,y:number,width:number,height:number}|null} rect
   */
  setFrameClip(rect) {
    this.frameClip = rect;
  }

  /** Clip-path for the canvas, from the frame clip and the picture position. */
  canvasClip(content) {
    const frame = this.frameClip;
    if (!frame) return '';
    const left = content.x;
    const top = content.y;
    const right = left + content.width;
    const bottom = top + content.height;
    const cl = Math.max(0, frame.x - left);
    const ct = Math.max(0, frame.y - top);
    const cr = Math.max(0, right - (frame.x + frame.width));
    const cb = Math.max(0, bottom - (frame.y + frame.height));
    if (!cl && !ct && !cr && !cb) return '';
    return `inset(${ct}px ${cr}px ${cb}px ${cl}px)`;
  }

  /** Show the custom control bar (only for videos that had native controls). */
  setCustomControls(enabled) {
    this.controlsEnabled = enabled;
    if (!enabled) this.setControlsVisible(false);
  }

  setControlsVisible(visible) {
    if (!this.controlsEnabled) visible = false;
    if (this.controlsVisible === visible) return;
    this.controlsVisible = visible;
    this.bar.classList.toggle('visible', visible);
    this.bar.setAttribute('aria-hidden', visible ? 'false' : 'true');
  }

  setPlaying(playing) {
    if (this.playing === playing) return;
    this.playing = playing;
    this.playButton.innerHTML = playing ? ICONS.pause : ICONS.play;
    const label = playing ? 'Пауза' : 'Воспроизвести';
    this.playButton.setAttribute('aria-label', label);
    this.playButton.title = label;
  }

  setMuted(muted) {
    this.muteButton.innerHTML = muted ? ICONS.muted : ICONS.volume;
    const label = muted ? 'Включить звук' : 'Выключить звук';
    this.muteButton.setAttribute('aria-label', label);
    this.muteButton.title = label;
  }

  setFullscreen(active) {
    this.fullscreenButton.innerHTML = active ? ICONS.exitFullscreen : ICONS.fullscreen;
    const label = active ? 'Выйти из полноэкранного режима' : 'Во весь экран';
    this.fullscreenButton.setAttribute('aria-label', label);
    this.fullscreenButton.title = label;
  }

  /**
   * @param {number} current seconds
   * @param {number} duration seconds (may be Infinity for live streams)
   */
  setTime(current, duration) {
    const live = !Number.isFinite(duration) || duration <= 0;
    this.live = live;
    this.timeCurrent.textContent = formatTime(current);
    this.timeDuration.textContent = live ? 'эфир' : formatTime(duration);
    this.seek.disabled = live;
    if (!live && !this.dragging) {
      const value = Math.max(0, Math.min(duration, current));
      this.seek.max = String(duration);
      this.seek.value = String(value);
    }
  }
}

/**
 * @param {CSSStyleDeclaration} style
 * @param {string} name
 * @param {string} value
 */
function setImportant(style, name, value) {
  style.setProperty(name, value, 'important');
}

/**
 * @param {number} seconds
 * @returns {string}
 */
function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
