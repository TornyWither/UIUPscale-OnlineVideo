import { inspectVideo, visibleArea } from './measure.js';
import { announceFrameVideo, frameRole, requestFrameBounds, visibleInFrame } from './frames.js';
import { setSubFrameOffset } from './measure.js';
import { BlobSource, probeCors as canReloadAsBlob, BLOB_DELAY_MS } from './blob-source.js';
import { Overlay } from './overlay.js';
import { Upscaler } from '../core/upscaler.js';
import { FrameLoop } from '../core/frame-loop.js';
import { MODE_LADDERS, NEURAL_MODES } from '../core/modes.js';
import { normalizeSettings } from '../shared/settings.js';
import { computeUpscaleLayout, MAX_OUTPUT_SIDE } from './geometry.js';

const RECHECK_MS = 1000;
const CONTROLS_HIDE_MS = 2500;
const DETACHED_GRACE_MS = 2000;
const PERF_WINDOW_MS = 1000;
const PERF_SLOW_STREAK = 3;
const PERF_SHARE = 0.55;

/**
 * One enabled video. Owns the overlay, WebGL context, frame loop and the
 * state machine that temporarily suspends rendering when the video is in
 * native fullscreen, hidden, not enlarged enough or detached from the page.
 */
export class VideoSession {
  /**
   * @param {HTMLVideoElement} video
   * @param {{mode:string, sharpness:number}} settings
   * @param {(error:{code:string, detail?:string}) => void} onFatal
   * @param {ReturnType<typeof import('./frames.js').createFrameBus> | null} [bus]
   * @param {((video:HTMLVideoElement) => void) | null} [onDetached] called once
   *   when the video leaves the page, before any grace period
   */
  constructor(video, settings, onFatal, bus = null, onDetached = null) {
    this.bus = bus;
    this.onDetached = onDetached;
    this.detachNotified = false;
    this.video = video;
    this.settings = normalizeSettings(settings);
    this.onFatal = onFatal;
    this.doc = video.ownerDocument;
    this.win = this.doc.defaultView;
    this.originalControls = video.controls;
    this.originalTabIndexAttr = video.getAttribute('tabindex');
    this.tabIndexForced = false;

    this.ladder = MODE_LADDERS[this.settings.mode];
    this.modeIndex = 0;
    this.mode = this.ladder[0];

    this.overlay = null;
    this.upscaler = null;
    this.loop = null;
    this.current = null;
    this.correction = { x: 0, y: 0 };
    this.active = false;
    this.running = false;
    this.disposed = false;
    this.customControlsActive = false;
    this.suspended = null;
    this.suspendedDetail = undefined;
    this.detachedAt = 0;
    this.detachNotified = false;
    this.timer = 0;
    this.hideControlsTimer = 0;
    this.resizeObserver = null;
    this.controlsObserver = null;
    this.perf = this.freshPerf();
    /** Local blob copy of a CORS-less source, created on demand. */
    this.blob = null;
    this.blobTimer = 0;
    this.frameOffsetCached = false;
    /** Completed programs of the neural pipeline currently compiling. */
    this.compileProgress = 0;
    /** Neural mode requested but FSR is still on screen while it compiles. */
    this.drawingWith = null;

    this.onRefreshEvent = () => this.refresh();
    this.onPlay = () => this.onPlaybackChange();
    this.onPause = () => this.onPlaybackChange();
    this.onEnded = () => this.onPlaybackChange();
    this.onTimeUpdate = () => {
      if (this.active && this.originalControls) this.updateTime();
    };
    this.onDurationChange = () => {
      if (this.active && this.originalControls) this.updateTime();
    };
    this.onVolumeChange = () => {
      if (this.active && this.originalControls) this.overlay?.setMuted(this.video.muted);
    };
    this.onFullscreenChange = () => this.handleFullscreenChange();
    this.onPointerActivity = () => {
      if (this.active) this.showControls();
    };
    this.onPointerLeave = () => {
      if (this.active) this.scheduleHide();
    };
    this.onVideoClick = (event) => {
      if (!this.active || !this.customControlsActive) return;
      if (event.button !== 0) return;
      const wasPaused = this.video.paused || this.video.ended;
      // Let the page's own click handlers run first. If one of them already
      // toggled playback, do not toggle it a second time. This keeps sites that
      // add their own click-to-play handler on top of native controls working.
      // A timeout, unlike a microtask, runs after every click listener of the
      // page has had its turn (microtask checkpoints happen between listeners).
      setTimeout(() => {
        if (this.disposed || !this.active || !this.customControlsActive) return;
        if (event.defaultPrevented) return;
        const nowPaused = this.video.paused || this.video.ended;
        if (nowPaused !== wasPaused) return;
        if (wasPaused) this.video.play().catch(() => {});
        else this.video.pause();
        this.showControls();
      }, 0);
    };
    this.onVideoPointerDown = (event) => {
      if (!this.active || !this.customControlsActive) return;
      if (event.button !== 0) return;
      try {
        this.video.focus({ preventScroll: true });
      } catch {
        // Keyboard shortcuts are optional.
      }
    };
    this.onVideoKeyDown = (event) => {
      if (!this.active || !this.customControlsActive) return;
      this.handleShortcut(event);
    };
    this.onHostClick = (event) => {
      if (!this.active || !this.customControlsActive) return;
      if (event.composedPath().includes(this.overlay.bar)) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        this.overlay.host.focus({ preventScroll: true });
      } catch {
        // Keyboard shortcuts are optional.
      }
      this.togglePlay();
      this.showControls();
    };
    this.onHostKeyDown = (event) => {
      if (!this.active || !this.customControlsActive) return;
      const path = event.composedPath();
      if (path.includes(this.overlay.bar)) {
        const focused = path.find(
          (node) => node?.nodeType === 1 && (node.tagName === 'BUTTON' || node.tagName === 'INPUT'),
        );
        // Let a focused range input handle its own arrows/Home/End, and let a
        // focused button handle Space/Enter as a button activation.
        if (
          focused?.tagName === 'INPUT' &&
          ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
        ) {
          return;
        }
        if (
          focused?.tagName === 'BUTTON' &&
          (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter')
        ) {
          return;
        }
      }
      this.handleShortcut(event);
    };
  }

  /**
   * Create the overlay and WebGL context. Throws an Error with a `code`
   * property when the video cannot be upscaled right now.
   */
  start() {
    if (this.disposed) throw codedError('removed');

    const first = inspectVideo(this.video);
    if (!first.ok) throw codedError(first.code, first.detail);

    this.overlay = new Overlay({
      onTogglePlay: () => this.togglePlay(),
      onSeek: (time) => this.seekTo(time),
      onToggleMute: () => this.toggleMute(),
      onToggleFullscreen: () => this.toggleFullscreen(),
      onControlInteraction: () => this.showControls(),
      onControlLeave: () => this.scheduleHide(),
    });
    this.overlay.host.tabIndex = -1;
    const { isSub } = frameRole();
    this.overlay.frameRelative = isSub;
    this.inSubFrameFlag = isSub;
    if (isSub) announceFrameVideo(this.bus, this.video);

    try {
      this.upscaler = new Upscaler(this.overlay.canvas);
    } catch (error) {
      this.overlay.detach();
      this.overlay = null;
      throw codedError('webgl', errorMessage(error));
    }
    this.applyAnimeSupport();

    this.running = true;
    const measured = this.measure();
    if (!measured.ok) {
      this.dispose();
      throw codedError(measured.code, measured.detail);
    }

    this.loop = new FrameLoop(this.video, () => this.onFrame());
    this.setupObserversAndListeners();

    try {
      this.activate(measured, true);
    } catch (error) {
      this.dispose();
      throw error;
    }

    this.timer = setInterval(() => this.refresh(), RECHECK_MS);
    this.releaseOnUnload();
  }

  inSubFrame() {
    return this.inSubFrameFlag === true;
  }

  /** @param {{mode:string, sharpness:number}} value */
  setSettings(value) {
    const before = this.settings.mode;
    const next = normalizeSettings(value);
    this.settings = next;
    if (next.mode !== before) {
      this.ladder = MODE_LADDERS[next.mode];
      this.modeIndex = 0;
      this.mode = this.ladder[0];
      this.perf = this.freshPerf();
    }
    // A neural mode draws with FSR until its programs are compiled. The
    // status should name what is really on screen, not the pending pipeline.
    if (NEURAL_MODES.includes(this.mode) && this.upscaler) {
      // Start compiling now so the first frame already reports the progress.
      this.upscaler.warmUp(this.mode);
      this.drawingWith = this.upscaler.pipelines.has(this.mode) ? null : 'fsr';
    } else if (next.mode !== before) {
      this.drawingWith = null;
    }
    this.applyAnimeSupport();
    if (next.auto === false && this.autoArmed) {
      // Automatic mode was switched off in the popup: this session ends.
      return this.status();
    }
    if (this.active) {
      // Apply a change immediately, including while paused. The popup
      // throttles slider changes, so this stays cheap.
      this.compileProgress = 0;
      this.draw();
      this.updateControls();
    }
    return this.status();
  }

  /** If the GPU cannot run the neural pipelines, silently use FSR for this session. */
  applyAnimeSupport() {
    if (!this.upscaler || !NEURAL_MODES.includes(this.mode) || this.upscaler.supportsAnime4k) return;
    const fallback = this.ladder.indexOf('fsr');
    if (fallback > this.modeIndex) {
      this.modeIndex = fallback;
      this.mode = this.ladder[fallback];
      this.perf = this.freshPerf();
    }
  }

  status() {
    const source =
      this.video.videoWidth && this.video.videoHeight
        ? { width: this.video.videoWidth, height: this.video.videoHeight }
        : null;
    const output =
      this.active && this.overlay
        ? { width: this.overlay.canvas.width, height: this.overlay.canvas.height }
        : null;
    return {
      enabled: true,
      active: this.active,
      mode: this.drawingWith ?? this.mode,
      preferredMode: this.settings.mode,
      sharpness: this.settings.sharpness,
      degraded: this.modeIndex > 0,
      compileProgress: this.upscaler?.compiling ? this.compileProgress : 0,
      source,
      output,
      reason: this.active ? null : this.suspended,
      detail: this.active ? undefined : this.suspendedDetail,
      fullscreen: this.active && this.doc.fullscreenElement === this.overlay?.host,
    };
  }

  /** Called when the video width/height, display box or element changes. */
  refresh() {
    if (this.disposed || !this.running) return;
    if (this.inSubFrame() && !this.frameOffsetCached) {
      this.frameOffsetCached = true;
      this.requestFrameOffset();
    }

    if (!this.video.isConnected) {
      // Streaming players replace the <video> on quality or ad changes: tell
      // the controller at once so it can adopt the new element without a gap.
      if (!this.detachNotified) {
        this.detachNotified = true;
        this.onDetached?.(this.video);
      }
      if (!this.detachedAt) this.detachedAt = performance.now();
      if (this.active) this.suspend('detached');
      else this.setSuspended('detached');
      if (performance.now() - this.detachedAt >= DETACHED_GRACE_MS) {
        this.reportFatal('removed');
      }
      return;
    }
    this.detachedAt = 0;

    if (!this.originalControls && this.video.controls) {
      // The site itself switched native controls on. They would be hidden
      // behind the opaque canvas, so step aside until the site hides them.
      if (this.active) this.suspend('native-controls');
      else this.setSuspended('native-controls');
      return;
    }

    const measured = this.measure();
    if (!measured.ok) {
      if (measured.fatal) {
        this.reportFatal(measured.code, measured.detail);
      } else if (this.active) {
        this.suspend(measured.code, measured.detail);
      } else {
        this.setSuspended(measured.code, measured.detail);
      }
      return;
    }

    if (!this.active) {
      this.activate(measured);
      return;
    }

    const changed = this.applyLayout(measured);
    // While paused there are no new video frames, so redraw only when the
    // geometry or source actually changed. The periodic re-check otherwise
    // costs no GPU time.
    if (this.video.paused && changed) this.draw();
  }

  /**
   * @returns {{ok:true, fullscreen:boolean, layout:object, geometry:object|null, style:CSSStyleDeclaration|null, dpr:number} | {ok:false, code:string, detail?:string, fatal?:boolean}}
   */
  measure() {
    if (this.overlay && this.doc.fullscreenElement === this.overlay.host) {
      return this.measureFullscreen();
    }
    return inspectVideo(this.video, {
      maxOutput: this.upscaler?.maxSize ?? MAX_OUTPUT_SIDE,
      maxSource: this.upscaler?.textureLimit ?? Infinity,
    });
  }

  measureFullscreen() {
    if (!this.video.isConnected) return { ok: false, code: 'removed' };
    if (this.video.mediaKeys || this.video.webkitKeys) {
      return { ok: false, code: 'drm', fatal: true };
    }
    if (this.video.readyState < 2 || !this.video.videoWidth || !this.video.videoHeight) {
      return { ok: false, code: 'no-frame' };
    }
    if (
      this.upscaler &&
      (this.video.videoWidth > this.upscaler.textureLimit || this.video.videoHeight > this.upscaler.textureLimit)
    ) {
      return {
        ok: false,
        code: 'source-too-large',
        detail: `${this.video.videoWidth}×${this.video.videoHeight} > ${this.upscaler.textureLimit}`,
        fatal: true,
      };
    }

    const host = this.overlay.host;
    const width = host.clientWidth || this.win.innerWidth;
    const height = host.clientHeight || this.win.innerHeight;
    const dpr = this.win.devicePixelRatio || 1;
    const layout = computeUpscaleLayout({
      videoWidth: this.video.videoWidth,
      videoHeight: this.video.videoHeight,
      boxWidth: width,
      boxHeight: height,
      objectFit: 'contain',
      objectPosition: '50% 50%',
      dpr,
      fullscreen: true,
      screenWidth: width,
      screenHeight: height,
      maxOutput: this.upscaler?.maxSize ?? MAX_OUTPUT_SIDE,
    });
    if (!layout.ok) return layout;
    return {
      ok: true,
      fullscreen: true,
      layout,
      geometry: null,
      style: null,
      dpr,
    };
  }

  /**
   * @param {{ok:true, fullscreen?:boolean, layout:object, geometry?:object|null, style?:CSSStyleDeclaration|null, dpr:number}} measured
   * @param {boolean} [initial]
   */
  activate(measured, initial = false) {
    if (this.active) {
      this.applyLayout(measured);
      return;
    }

    this.overlay.attach(this.video);
    this.active = true;
    this.suspended = null;
    this.suspendedDetail = undefined;
    if (this.originalControls) this.setCustomControlsActive(true);

    this.applyLayout(measured);
    this.loop.start();
    this.perf = this.freshPerf();
    this.updateControls();
    this.draw(initial);
    if (this.disposed) return;
    this.showControls();
  }

  /**
   * @param {{ok:true, fullscreen?:boolean, layout:object, geometry?:object|null}} measured
   * @returns {boolean} true when something requiring a new frame changed
   */
  applyLayout(measured) {
    if (!this.overlay || this.disposed) return false;
    this.overlay.attach(this.video);

    if (measured.fullscreen) {
      this.overlay.showFullscreen();
    } else {
      const geometry = measured.geometry;
      this.overlay.showNormal({
        ...geometry,
        left: geometry.left + this.correction.x,
        top: geometry.top + this.correction.y,
      });
      this.correctPosition(measured);
    }

    this.overlay.placeCanvas(measured.layout.content);
    this.overlay.setOutputSize(measured.layout.outWidth, measured.layout.outHeight);
    this.overlay.setFullscreen(measured.fullscreen === true);

    const source = { width: this.video.videoWidth, height: this.video.videoHeight };
    const prev = this.current;
    const changed =
      !prev ||
      prev.fullscreen !== measured.fullscreen ||
      prev.layout.outWidth !== measured.layout.outWidth ||
      prev.layout.outHeight !== measured.layout.outHeight ||
      prev.layout.content.x !== measured.layout.content.x ||
      prev.layout.content.y !== measured.layout.content.y ||
      prev.layout.content.width !== measured.layout.content.width ||
      prev.layout.content.height !== measured.layout.content.height ||
      !prev.source ||
      prev.source.width !== source.width ||
      prev.source.height !== source.height;

    this.current = { ...measured, source };
    return changed;
  }

  /**
   * Handles fixed-position elements and transformed ancestors: compare where
   * the host actually landed with where the video is on screen and remember
   * the small correction.
   */
  correctPosition(measured) {
    const hostRect = this.overlay.host.getBoundingClientRect();
    const videoRect = this.video.getBoundingClientRect();
    const dx = videoRect.left + this.video.clientLeft - hostRect.left;
    const dy = videoRect.top + this.video.clientTop - hostRect.top;
    if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return;
    this.correction.x += dx;
    this.correction.y += dy;
    const geometry = measured.geometry;
    this.overlay.showNormal({
      ...geometry,
      left: geometry.left + this.correction.x,
      top: geometry.top + this.correction.y,
    });
  }

  /** @param {string} reason @param {string} [detail] */
  suspend(reason, detail) {
    if (this.disposed) return;
    if (!this.active) {
      this.setSuspended(reason, detail);
      return;
    }

    const wasHostFullscreen = this.doc.fullscreenElement === this.overlay.host;
    this.active = false;
    this.clearHideTimer();
    this.loop?.stop();
    if (this.customControlsActive) this.setCustomControlsActive(false);
    this.overlay.setControlsVisible(false);
    this.overlay.hide();
    this.overlay.setFullscreen(false);
    this.suspended = reason;
    this.suspendedDetail = detail;

    if (wasHostFullscreen) {
      const pending = this.doc.exitFullscreen?.();
      pending?.catch(() => {});
    }
  }

  /** @param {string} reason @param {string} [detail] */
  setSuspended(reason, detail) {
    this.suspended = reason;
    this.suspendedDetail = detail;
  }

  /** Enable or restore browser controls for videos that originally had them. */
  setCustomControlsActive(active) {
    if (!this.originalControls) return;
    if (this.customControlsActive === active) return;
    this.customControlsActive = active;
    this.overlay.setCustomControls(active);

    if (active) {
      if (this.video.controls) this.video.controls = false;
      // A video that was focusable only because it had native controls can
      // stop being focusable when `controls` is removed. An explicit
      // tabindex makes the keyboard shortcuts work reliably.
      if (this.originalTabIndexAttr === null || Number(this.originalTabIndexAttr) < 0) {
        if (this.video.getAttribute('tabindex') !== '0') {
          this.video.setAttribute('tabindex', '0');
        }
        this.tabIndexForced = true;
      }
    } else {
      this.clearHideTimer();
      this.video.controls = this.originalControls;
      this.restoreTabIndex();
    }
  }

  restoreTabIndex() {
    if (!this.tabIndexForced) return;
    if (this.originalTabIndexAttr === null) this.video.removeAttribute('tabindex');
    else this.video.setAttribute('tabindex', this.originalTabIndexAttr);
    this.tabIndexForced = false;
  }

  draw(initial = false) {
    if (this.disposed || !this.active || !this.upscaler || !this.current) return;

    if (this.upscaler.contextLost) {
      if (initial) throw codedError('context-lost');
      this.reportFatal('context-lost');
      return;
    }

    try {
      this.upscaler.render(this.video, this.video.videoWidth, this.video.videoHeight, {
        mode: this.mode,
        sharpness: this.settings.sharpness,
        denoise: true,
      });
    } catch (error) {
      if (initial) {
        if (error?.name === 'SecurityError') throw codedError('cross-origin');
        throw codedError('render-error', errorMessage(error));
      }
      if (error?.name === 'SecurityError') {
        // Not fatal yet: a local blob copy sidesteps CORS when the CDN allows
        // it. Use FSR meanwhile and try again once the copy is ready.
        this.scheduleBlobAdoption();
        return;
      }
      this.reportFatal('render-error', errorMessage(error));
      return;
    }

    if (this.upscaler.contextLost) {
      if (initial) throw codedError('context-lost');
      this.reportFatal('context-lost');
      return;
    }

    this.observePerformance();
    if (this.drawingWith && !this.upscaler.compiling && this.upscaler.pipelines.has(this.mode)) {
      // The pipeline became ready: the next frame uses it.
      this.drawingWith = null;
    }
    // Compile at most one neural program per frame, so the page stays responsive.
    if (this.upscaler.compiling) {
      this.compileProgress++;
      this.upscaler.stepCompile();
    } else {
      this.compileProgress = 0;
    }
  }

  onFrame() {
    if (this.disposed || !this.active || !this.current) return;
    if (!this.originalControls && this.video.controls) {
      this.refresh();
      return;
    }
    if (
      this.video.videoWidth !== this.current.source.width ||
      this.video.videoHeight !== this.current.source.height
    ) {
      // Source resolution or aspect ratio changed (quality switch, new clip).
      this.refresh();
      return;
    }
    this.draw();
  }

  setupObserversAndListeners() {
    const video = this.video;
    video.addEventListener('resize', this.onRefreshEvent);
    video.addEventListener('loadeddata', this.onRefreshEvent);
    video.addEventListener('emptied', this.onRefreshEvent);
    video.addEventListener('loadstart', this.onRefreshEvent);
    video.addEventListener('play', this.onPlay);
    video.addEventListener('pause', this.onPause);
    video.addEventListener('ended', this.onEnded);
    video.addEventListener('timeupdate', this.onTimeUpdate);
    video.addEventListener('durationchange', this.onDurationChange);
    video.addEventListener('volumechange', this.onVolumeChange);
    video.addEventListener('seeking', this.onTimeUpdate);
    this.doc.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.win.addEventListener('resize', this.onRefreshEvent);
    this.win.visualViewport?.addEventListener('resize', this.onRefreshEvent);

    this.resizeObserver = new ResizeObserver(() => this.refresh());
    this.resizeObserver.observe(video);

    if (this.originalControls) {
      video.addEventListener('click', this.onVideoClick);
      video.addEventListener('keydown', this.onVideoKeyDown);
      video.addEventListener('pointermove', this.onPointerActivity, { passive: true });
      video.addEventListener('pointerdown', this.onPointerActivity, { passive: true });
      video.addEventListener('pointerdown', this.onVideoPointerDown, { passive: true });
      video.addEventListener('pointerleave', this.onPointerLeave, { passive: true });
      this.overlay.host.addEventListener('click', this.onHostClick);
      this.overlay.host.addEventListener('keydown', this.onHostKeyDown);
      this.overlay.host.addEventListener('pointermove', this.onPointerActivity, { passive: true });
      this.overlay.host.addEventListener('pointerdown', this.onPointerActivity, { passive: true });
    } else {
      // If the site switches its own native controls on, step aside quickly
      // instead of waiting for the periodic re-check.
      this.controlsObserver = new MutationObserver(() => this.refresh());
      this.controlsObserver.observe(video, { attributes: true, attributeFilter: ['controls'] });
    }
  }

  removeListeners() {
    const video = this.video;
    video.removeEventListener('resize', this.onRefreshEvent);
    video.removeEventListener('loadeddata', this.onRefreshEvent);
    video.removeEventListener('emptied', this.onRefreshEvent);
    video.removeEventListener('loadstart', this.onRefreshEvent);
    video.removeEventListener('play', this.onPlay);
    video.removeEventListener('pause', this.onPause);
    video.removeEventListener('ended', this.onEnded);
    video.removeEventListener('timeupdate', this.onTimeUpdate);
    video.removeEventListener('durationchange', this.onDurationChange);
    video.removeEventListener('volumechange', this.onVolumeChange);
    video.removeEventListener('seeking', this.onTimeUpdate);
    this.doc.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.win.removeEventListener('resize', this.onRefreshEvent);
    this.win.visualViewport?.removeEventListener('resize', this.onRefreshEvent);

    if (this.overlay) {
      const host = this.overlay.host;
      host.removeEventListener('click', this.onHostClick);
      host.removeEventListener('keydown', this.onHostKeyDown);
      host.removeEventListener('pointermove', this.onPointerActivity);
      host.removeEventListener('pointerdown', this.onPointerActivity);
    }
    if (this.originalControls) {
      video.removeEventListener('click', this.onVideoClick);
      video.removeEventListener('keydown', this.onVideoKeyDown);
      video.removeEventListener('pointermove', this.onPointerActivity);
      video.removeEventListener('pointerdown', this.onPointerActivity);
      video.removeEventListener('pointerdown', this.onVideoPointerDown);
      video.removeEventListener('pointerleave', this.onPointerLeave);
    }
  }

  onPlaybackChange() {
    if (!this.active) return;
    this.updateControls();
    this.showControls();
  }

  updateControls() {
    if (!this.overlay) return;
    this.overlay.setPlaying(!this.video.paused && !this.video.ended);
    this.overlay.setMuted(this.video.muted);
    this.overlay.setTime(this.video.currentTime, this.video.duration);
    this.overlay.setFullscreen(this.doc.fullscreenElement === this.overlay.host);
  }

  updateTime() {
    if (!this.overlay) return;
    this.overlay.setTime(this.video.currentTime, this.video.duration);
  }

  showControls() {
    if (!this.active || !this.customControlsActive) return;
    this.clearHideTimer();
    this.overlay.setControlsVisible(true);
    this.scheduleHide();
  }

  scheduleHide() {
    this.clearHideTimer();
    if (!this.active || !this.customControlsActive) return;
    if (this.video.paused || this.video.ended) return;

    this.hideControlsTimer = setTimeout(() => {
      this.hideControlsTimer = 0;
      if (!this.active || !this.customControlsActive) return;
      // Keep the bar reachable while the pointer or keyboard focus is on it.
      if (this.overlay.bar.matches(':hover')) return;
      // A button clicked with the mouse keeps focus but is not :focus-visible;
      // it must not keep the controls on screen forever. Keyboard focus does.
      if (this.overlay.root.activeElement?.matches(':focus-visible')) return;
      if (this.overlay.dragging) return;
      this.overlay.setControlsVisible(false);
    }, CONTROLS_HIDE_MS);
  }

  clearHideTimer() {
    if (this.hideControlsTimer) {
      clearTimeout(this.hideControlsTimer);
      this.hideControlsTimer = 0;
    }
  }

  handleFullscreenChange() {
    if (this.disposed || !this.overlay) return;
    const hostFullscreen = this.doc.fullscreenElement === this.overlay.host;
    this.overlay.setFullscreen(hostFullscreen);
    this.refresh();
    if (hostFullscreen && this.active) {
      try {
        this.overlay.host.focus({ preventScroll: true });
      } catch {
        // Focusing is a convenience for keyboard shortcuts.
      }
      this.showControls();
      this.updateControls();
    }
  }

  togglePlay() {
    if (this.video.paused || this.video.ended) {
      this.video.play().catch(() => {});
    } else {
      this.video.pause();
    }
  }

  seekTo(time) {
    if (!Number.isFinite(time)) return;
    const duration = this.video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    this.video.currentTime = Math.min(duration, Math.max(0, time));
  }

  seekBy(delta) {
    if (!Number.isFinite(this.video.duration)) return;
    this.seekTo(this.video.currentTime + delta);
  }

  toggleMute() {
    this.video.muted = !this.video.muted;
  }

  changeVolume(delta) {
    this.video.volume = Math.min(1, Math.max(0, this.video.volume + delta));
  }

  toggleFullscreen() {
    const host = this.overlay?.host;
    if (!host) return;
    if (this.doc.fullscreenElement === host) {
      const pending = this.doc.exitFullscreen?.();
      pending?.catch(() => {});
    } else {
      const pending = host.requestFullscreen?.();
      pending?.catch(() => {});
    }
  }

  handleShortcut(event) {
    if (!this.active || !this.customControlsActive) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.repeat) return;

    switch (event.key) {
      case ' ':
      case 'Spacebar':
      case 'k':
      case 'K':
        event.preventDefault();
        event.stopPropagation();
        this.togglePlay();
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        event.preventDefault();
        event.stopPropagation();
        this.seekBy(event.key === 'ArrowLeft' ? -5 : 5);
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        event.preventDefault();
        event.stopPropagation();
        this.changeVolume(event.key === 'ArrowUp' ? 0.1 : -0.1);
        break;
      case 'm':
      case 'M':
        event.preventDefault();
        event.stopPropagation();
        this.toggleMute();
        break;
      case 'f':
      case 'F':
        event.preventDefault();
        event.stopPropagation();
        this.toggleFullscreen();
        break;
      default:
        return;
    }
    this.updateControls();
    this.showControls();
  }

  freshPerf() {
    return { lastAt: 0, lastFrames: 0, slow: 0, costEma: 0 };
  }

  observePerformance() {
    if (this.video.paused || this.video.ended || !this.upscaler) return;
    const now = performance.now();

    if (!this.perf.lastAt) {
      const quality = this.video.getVideoPlaybackQuality?.();
      this.perf.lastAt = now;
      this.perf.lastFrames = quality?.totalVideoFrames ?? 0;
      return;
    }
    const elapsed = now - this.perf.lastAt;
    if (elapsed < PERF_WINDOW_MS) return;

    const quality = this.video.getVideoPlaybackQuality?.();
    const totalFrames = quality?.totalVideoFrames ?? 0;
    const frames = totalFrames - this.perf.lastFrames;
    this.perf.lastAt = now;
    this.perf.lastFrames = totalFrames;
    if (frames <= 0) {
      this.perf.slow = 0;
      return;
    }

    const videoFps = (frames * 1000) / elapsed;

    const t0 = performance.now();
    let cost;
    try {
      this.upscaler.finish();
      cost = performance.now() - t0;
    } catch {
      // Measuring is best-effort; never let it break playback.
      this.perf.slow = 0;
      return;
    }
    this.perf.costEma = this.perf.costEma ? this.perf.costEma * 0.6 + cost * 0.4 : cost;

    const fps = Math.min(120, Math.max(24, videoFps));
    const threshold = (1000 / fps) * PERF_SHARE;
    if (this.perf.costEma > threshold) {
      this.perf.slow++;
      if (this.perf.slow >= PERF_SLOW_STREAK) this.stepDown();
    } else {
      this.perf.slow = 0;
    }
  }

  stepDown() {
    this.perf = this.freshPerf();
    if (this.modeIndex + 1 >= this.ladder.length) {
      this.reportFatal('gpu-slow');
      return;
    }
    this.modeIndex++;
    this.mode = this.ladder[this.modeIndex];
    // Give the lighter mode a clean measurement window.
    this.perf = this.freshPerf();
    if (this.video.paused) this.draw();
  }

  /**
   * The iframe may be scrolled or covered by the page around it. Ask the
   * enclosing page for this frame's position so the picture is only drawn
   * where it is actually visible.
   */
  async requestFrameOffset() {
    if (!this.bus || !this.video.isConnected) return;
    const area = visibleArea(this.video, this.win);
    this.frameBounds = await requestFrameBounds(this.bus, { width: area.x + area.width, height: area.y + area.height });
    this.dispatchFrameOffset(this.frameBounds);
  }

  dispatchFrameOffset(bounds) {
    this.frameBounds = bounds;
    if (bounds) setSubFrameOffset(bounds);
    if (!this.overlay) return;
    const area = visibleArea(this.video, this.win);
    this.overlay.setFrameClip(visibleInFrame({ width: area.x + area.width, height: area.y + area.height }, bounds));
  }

  /** Page unload / navigation: drop the context while the page still runs JS. */
  releaseOnUnload() {
    this.onUnload = () => {
      if (this.upscaler) {
        try {
          this.upscaler.dispose();
        } catch {
          // Best effort: the document is going away.
        }
        this.upscaler = null;
      }
    };
    this.win.addEventListener('pagehide', this.onUnload);
    this.win.addEventListener('unload', this.onUnload);
  }

  reportFatal(code, detail) {
    if (this.disposed) return;
    const onFatal = this.onFatal;
    this.dispose();
    onFatal?.({ code, detail });
  }

  /**
   * Replace a CORS-less source with a local blob copy so the GPU can read its
   * frames. The copy starts only after a second of playback, so ads and
   * pre-roll clips are not downloaded.
   */
  scheduleBlobAdoption() {
    if (this.blobTimer || this.blob?.active) return;
    const src = this.video.currentSrc;
    if (!src || !/^(https?):/i.test(src)) return;
    clearTimeout(this.blobTimer);
    this.blobTimer = setTimeout(() => {
      this.blobTimer = 0;
      if (this.disposed || this.blob?.active) return;
      const current = this.video.currentSrc;
      if (!current || !/^https?:/i.test(current)) return;
      this.adoptBlob(current);
    }, BLOB_DELAY_MS);
  }

  async adoptBlob(url) {
    if (!(await canReloadAsBlob(url)) || this.disposed) return;
    const wasActive = this.active;
    this.blob = new BlobSource(this.video, {
      onEnded: () => this.onBlobReady(wasActive),
    });
    try {
      await this.blob.adopt(url);
    } catch {
      // The CDN refused the CORS fetch: the native video keeps playing,
      // exactly as before the attempt.
      this.blob?.dispose();
      this.blob = null;
    }
  }

  onBlobReady(wasActive) {
    if (this.disposed || !this.running) return;
    if (wasActive && !this.active) this.refresh();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.active = false;
    this.clearHideTimer();
    clearInterval(this.timer);
    this.timer = 0;

    this.removeListeners();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.controlsObserver?.disconnect();
    this.controlsObserver = null;
    this.loop?.stop();
    this.loop = null;

    if (this.overlay && this.doc.fullscreenElement === this.overlay.host) {
      const pending = this.doc.exitFullscreen?.();
      pending?.catch(() => {});
    }
    if (this.originalControls) this.video.controls = this.originalControls;
    this.restoreTabIndex();
    this.customControlsActive = false;

    if (this.onUnload) {
      this.win.removeEventListener('pagehide', this.onUnload);
      this.win.removeEventListener('unload', this.onUnload);
      this.onUnload = null;
    }
    clearTimeout(this.blobTimer);
    this.blobTimer = 0;
    this.blob?.dispose();
    this.blob = null;
    this.upscaler?.dispose();
    this.upscaler = null;
    this.overlay?.detach();
    this.overlay = null;
    this.current = null;
  }
}

/**
 * @param {string} code
 * @param {string} [detail]
 */
function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

function errorMessage(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
