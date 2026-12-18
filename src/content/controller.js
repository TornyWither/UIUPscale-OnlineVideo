import { rankVideos, rankVideosInFrame } from './video-finder.js';
import { inspectVideo } from './measure.js';
import { VideoSession } from './session.js';
import { frameRole, requestFrameBounds } from './frames.js';
import { visibleArea } from './measure.js';
import { normalizeSettings } from '../shared/settings.js';
import { currentOrigin, isSiteEnabled, setSiteEnabled } from '../shared/sites.js';

/** Errors that describe a condition which may have changed since the attempt. */
/** How long "the video is gone" is shown as "reconnecting" after a live player swap. */
const RECONNECT_GRACE_MS = 60000;

/** Retry cadence while the user wants the upscale but no usable video exists. */
const RETRY_MS = 1500;
/** Stop retrying a page that never gets a usable video (2 minutes). */
const RETRY_BUDGET_MS = 120000;

/** Fatal codes that a retry cannot fix: the source itself is unusable. */
const UNFIXABLE = new Set(['cross-origin', 'drm', 'source-too-large']);

const RETRYABLE = new Set([
  'no-video',
  'no-frame',
  'not-needed',
  'hidden',
  'too-small',
  'fullscreen-video',
  'transform',
  'position',
  'detached',
  'removed',
  'native-controls',
]);

/** The video vanished for a moment; the session is expected back. */

export class Controller {
  constructor({ bus = null } = {}) {
    this.settings = normalizeSettings({});
    this.session = null;
    this.lastError = null;
    this.queue = Promise.resolve();
    this.disposed = false;
    /** Cross-frame bus (null in tests and when the API is unavailable). */
    this.bus = bus;
    /** Where this frame sits on the page, as reported when the user clicks. */
    this.frameBounds = null;
    /** Latest word from a sub-frame that found a video. */
    this.remote = null;
    this.remoteAnnouncedAt = 0;
    this.remoteArea = null;
    this.remoteAt = 0;
    /** The user disabled the current page in automatic mode: stay off. */
    this.autoSuppressed = false;
    /** Auto mode is armed by the background worker. */
    this.autoArmed = false;
    /** Enable requested while the player had no frame yet. */
    this.pendingEnable = false;
    /** Last moment a session was actually drawing, for the "reconnecting" state. */
    this.lastActiveAt = 0;
    /** The user wants the upscale on this page, even if the video is gone now. */
    this.desired = false;
    /** A fatal error no retry can fix (DRM, cross-origin, huge source). */
    this.blocked = false;
    this.retryTimer = 0;
    this.retryUntil = 0;
    /** Remembered site preference, restored on load. */
    this.origin = currentOrigin();
    this.restoreSite();
  }

  /**
   * Automatic mode: enable as soon as the page has a usable video, without a
   * click. Does nothing once a session exists or the user turned it off.
   *
   * @param {{mode?:string, sharpness?:number, auto?:boolean}} settings
   * @returns {boolean} whether it did anything
   */
  autoStart(settings) {
    this.settings = normalizeSettings(settings);
    if (!this.settings.auto || this.autoSuppressed || this.session) return false;
    if (document.visibilityState === 'hidden') return false;
    const candidate = this.pickCandidate();
    if (!candidate || candidate.embedded || !candidate.inspected?.ok) return false;
    return this.enableCurrent().enabled === true;
  }

  /** A sub-frame that announced a video less than a few seconds ago. */
  remoteFromFrames() {
    if (this.remote && performance.now() - this.remoteAnnouncedAt < 5000) return this.remote;
    return null;
  }

  /**
   * Messages are serialized: two quick popup actions must not start two
   * sessions or race a session's own asynchronous fullscreen cleanup.
   *
   * @param {{type:string, settings?:{mode?:string, sharpness?:number}, [key:string]:unknown}} message
   */
  handle(message) {
    const task = this.queue.then(() => this.route(message));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async route(message) {
    if (this.disposed) {
      return { ok: false, error: { code: 'content-error', detail: 'controller superseded' } };
    }
    if (!message || typeof message.type !== 'string') {
      return { ok: false, error: { code: 'bad-message' } };
    }
    switch (message.type) {
      case 'LITE_UPSCALE_STATUS':
        return this.status();
      case 'LITE_UPSCALE_TOGGLE':
        return this.toggle(message.settings);
      case 'LITE_UPSCALE_SET_ENABLED':
        return this.setEnabled(message.enabled, message.settings, message.focus);
      case 'LITE_UPSCALE_ANNOUNCE':
        return this.announce(message.video, message.frame);
      case 'LITE_UPSCALE_FRAME_OFFSET':
        this.frameOffset = message.offset ?? null;
        return { ok: true };
      case 'LITE_UPSCALE_CONFIGURE':
        return this.configure(message.settings);
      case 'LITE_UPSCALE_AUTO':
        return this.auto(message.settings);
      default:
        return { ok: false, error: { code: 'bad-message' } };
    }
  }

  toggle(settings) {
    return this.setEnabled(!this.session, settings);
  }

  /**
   * Idempotent enable/disable. The popup uses this instead of TOGGLE so that
   * a stale UI state can never turn an already-on session off when the user
   * asked to turn it on (or vice versa).
   *
   * @param {boolean} enabled
   * @param {{mode?:string, sharpness?:number}} [settings]
   * @param {boolean} [focus]
   */
  async setEnabled(enabled, settings, focus = false) {
    // An explicit user action wins over the automatic-mode block: pressing
    // "enable" again must always work, even right after pressing "disable".
    this.autoSuppressed = false;
    this.pendingEnable = false;
    if (enabled) {
      if (settings) this.settings = normalizeSettings(settings);
      this.desired = true;
      this.blocked = false;
      this.retryUntil = performance.now() + RETRY_BUDGET_MS;
      setSiteEnabled(this.origin, true);
      if (this.session) {
        if (settings) this.session.setSettings(this.settings);
        return this.status();
      }
      // In a sub-frame take the user's click into account: the closest video
      // to the popup's iframe is the one being watched.
      if (focus) await this.locateFrame();
      const status = this.enableCurrent();
      this.scheduleRetry();
      return status;
    }
    if (this.session) {
      this.session.dispose();
      this.session = null;
    }
    // Turning it off wins over automatic mode for this page, whatever the
    // order of events: without this a scan tick could start the session again
    // a moment later while the popup still shows "off". A reload or an
    // explicit enable clears the block.
    this.autoSuppressed = true;
    this.desired = false;
    this.blocked = false;
    this.stopRetry();
    // Forgetting the site is what keeps it off on the next visit too.
    setSiteEnabled(this.origin, false);
    this.lastError = null;
    return this.status();
  }

  /**
   * Puts a remembered site back to work on load. The page may not have a video
   * yet (SPA, lazy player), so this keeps retrying for a while.
   */
  async restoreSite() {
    if (!this.origin) return;
    const enabled = await isSiteEnabled(this.origin);
    if (!enabled || this.disposed) return;
    this.desired = true;
    this.retryUntil = performance.now() + RETRY_BUDGET_MS;
    this.enableCurrent();
    this.scheduleRetry();
  }

  /**
   * The user wants the upscale here but the video is gone (background tab, ad,
   * player rebuild). Retry quietly until it is back, instead of staying off.
   */
  scheduleRetry() {
    if (this.retryTimer || this.disposed) return;
    this.retryTimer = setInterval(() => {
      if (this.disposed || !this.desired || this.blocked) {
        this.stopRetry();
        return;
      }
      if (this.session) {
        this.stopRetry();
        return;
      }
      if (performance.now() > this.retryUntil) {
        this.stopRetry();
        return;
      }
      this.enableCurrent();
    }, RETRY_MS);
  }

  stopRetry() {
    clearInterval(this.retryTimer);
    this.retryTimer = 0;
  }

  /** The tab became visible again: try at once, not on the next tick. */
  onVisible() {
    if (this.desired && !this.blocked && !this.session) this.enableCurrent();
  }

  /** Ask the enclosing page where this frame sits on screen (sub-frames only). */
  async locateFrame() {
    const { isSub } = frameRole();
    if (!isSub) return;
    const top = this.pickCandidate()?.video;
    const area = top ? visibleArea(top, window) : null;
    const hint = area ? { width: area.x + area.width, height: area.y + area.height } : null;
    this.frameBounds = (await requestFrameBounds(this.bus, hint)) ?? null;
  }

  /**
   * Called by a sub-frame when a <video> appears there. The frame records it
   * so the top frame can show "video found in a frame" instead of "no video".
   */
  announce(video, frame, area) {
    this.remoteAnnouncedAt = performance.now();
    this.remoteAt = this.remoteAnnouncedAt;
    this.remoteArea = area ?? null;
    this.remote = frame
      ? {
          width: Number(frame.width) || 0,
          height: Number(frame.height) || 0,
          playing: Boolean(video?.playing),
        }
      : null;
    return { ok: true };
  }

  enableCurrent() {
    this.lastError = null;

    const candidate = this.pickCandidate();
    if (!candidate) {
      this.lastError = { code: 'no-video' };
      return this.status();
    }
    if (candidate.embedded) {
      // This frame only shows a player iframe: the video is in that frame and
      // only its own controller can start a session for it.
      this.lastError = { code: 'in-frame' };
      return this.status();
    }
    if (!candidate.inspected.ok) {
      this.lastError = {
        code: candidate.inspected.code,
        detail: candidate.inspected.detail,
      };
      // The player may still be buffering: start by itself as soon as a frame
      // exists (players built on demand, WebTorrent streams, HLS manifests).
      if (RETRYABLE.has(candidate.inspected.code)) this.pendingEnable = true;
      return this.status();
    }

    const session = new VideoSession(
      candidate.video,
      this.settings,
      (error) => {
        this.onFatal(session, error);
      },
      this.bus,
      (video) => this.onVideoDetached(session, video),
    );
    try {
      session.start();
    } catch (error) {
      session.dispose();
      this.lastError = {
        code: error?.code ?? 'error',
        detail: error?.detail ?? error?.message,
      };
      return this.status();
    }
    this.session = session;
    this.stopRetry();
    return this.status();
  }

  configure(settings) {
    if (settings) this.settings = normalizeSettings(settings);
    return this.session ? this.session.setSettings(this.settings) : this.status();
  }

  /** Automatic-mode tick from the background worker. */
  auto(settings) {
    if (settings) this.settings = normalizeSettings(settings);
    const started = this.autoStart(this.settings);
    return { ...this.status(), started };
  }

  /**
   * Automatic mode: called when the tab is opened (or while it loads). Starts
   * the session as soon as a usable video exists, and keeps a session that
   * was suspended (paused video, "not needed" size) alive.
   *
   * @param {{mode?:string, sharpness?:number, auto?:boolean}} settings
   * @param {boolean} [armed] page was injected by the automatic mode
   * @returns {boolean} whether automatic mode wants this page
   */
  automatic(settings, armed = false) {
    this.settings = normalizeSettings(settings);
    if (!this.settings.auto) {
      if (this.session) {
        this.session.dispose();
        this.session = null;
      }
      return false;
    }
    // A periodic automatic tick must not override the user's "off"; only an
    // explicit arm (AUTO_ON) does, see rearm().
    this.autoArmed = this.autoArmed || armed;
    if (!this.autoArmed) return false;
    if (this.autoSuppressed) return true;
    if (this.session) {
      // A suspended session whose video is gone must give way to the new one.
      const candidate = this.pickCandidate();
      if (
        !this.session.active &&
        candidate?.video &&
        candidate.video !== this.session.video &&
        candidate.inspected?.ok
      ) {
        this.session.dispose();
        this.session = null;
        this.enableCurrent();
      }
      return true;
    }
    this.autoStart(this.settings);
    return true;
  }

  /**
   * The player threw its <video> away (quality switch, ad break, SPA rerender).
   * Streaming sites do this all the time; adopt the new element immediately
   * instead of reporting "video not found" and waiting for the scan.
   */
  onVideoDetached(session, video) {
    if (this.session !== session || this.disposed) return;
    const candidate = this.pickCandidate();
    if (!candidate || candidate.embedded || candidate.video === video) return;
    if (!candidate.inspected?.ok) return;
    this.session = null;
    session.dispose();
    this.lastError = null;
    this.enableCurrent();
  }

  onFatal(session, error) {
    if (this.session !== session) return;
    this.session = null;
    this.lastError = {
      code: error?.code ?? 'error',
      detail: error?.detail,
    };
    // A player that throws its video away keeps the user's choice alive; only
    // an unusable source is hopeless.
    if (this.desired && UNFIXABLE.has(this.lastError.code)) {
      this.blocked = true;
      this.stopRetry();
    }
  }

  priorityCandidate() {
    // A frame that announced a video inside an iframe of this page.
    if (this.remoteArea && performance.now() - this.remoteAt < 5000) {
      const found = rankVideosInFrame(this.remoteArea);
      if (found) return found;
    }
    if (this.frameBounds) return rankVideosInFrame(this.frameBounds);
    // A sub-frame's own viewport is the whole page as far as it can tell.
    // Remember it when this frame is asked to start: the enclosing page
    // started it too and both frames coordinate through the frame bus.
    return rankVideos()[0] ?? null;
  }

  pickCandidate() {
    const top = this.priorityCandidate();
    if (!top) {
      // No <video> in this frame. If the page shows a player in an iframe,
      // tell the popup so it can explain where the video actually is.
      const embedded = this.embeddedPlayers();
      if (embedded.length) {
        return {
          embedded: embedded[0],
          embeddedCount: embedded.length,
        };
      }
      return null;
    }
    return {
      video: top.video,
      inspected: inspectVideo(top.video),
      playing: top.playing,
      visibleArea: top.visibleArea,
    };
  }

  /** Visible iframes of the page (the frame that may hold the player). */
  embeddedPlayers() {
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const players = [];
    for (const frame of document.querySelectorAll('iframe, frame')) {
      const rect = frame.getBoundingClientRect();
      const visibleW = Math.max(0, Math.min(viewportW, rect.right) - Math.max(0, rect.left));
      const visibleH = Math.max(0, Math.min(viewportH, rect.bottom) - Math.max(0, rect.top));
      if (visibleW < 160 || visibleH < 120) continue;
      players.push({
        src: frame.getAttribute('src') ?? '',
        title: frame.getAttribute('title') ?? '',
        width: Math.round(visibleW),
        height: Math.round(visibleH),
      });
    }
    return players;
  }

  status() {
    if (this.session?.active) this.lastActiveAt = performance.now();
    if (this.desired && !this.session && !this.blocked) this.scheduleRetry();
    // A failed enable that only waited for the first frame: retry quietly.
    if (this.pendingEnable && !this.session && !this.disposed) {
      const candidate = this.pickCandidate();
      if (candidate?.inspected?.ok) {
        this.pendingEnable = false;
        this.enableCurrent();
      }
    }
    const context = this.remoteFromFrames();
    if (this.session) {
      return {
        ok: true,
        ...this.session.status(),
        candidate: null,
        error: null,
      };
    }

    const candidate = this.pickCandidate();
    if (!candidate) {
      if (context?.playing) {
        // The video lives in another frame that is already upscaling it.
        return this.inactiveStatus(null, null, null, { remote: { playing: true } });
      }
      // A streaming player can take its <video> away for a moment (ad break,
      // quality switch, SPA rerender). Do not claim "no video" while that lasts.
      const gap = performance.now() - this.lastActiveAt;
      if (this.lastActiveAt && gap < RECONNECT_GRACE_MS) {
        return this.inactiveStatus(null, null, { code: 'reconnecting' });
      }
      return this.inactiveStatus(
        null,
        this.lastError,
        this.lastError ?? { code: 'no-video' },
      );
    }

    if (candidate.embedded) {
      const frame = this.remoteFromFrames();
      return {
        ...this.inactiveStatus(
          null,
          null,
          null,
          {
            embedded: candidate.embedded,
            framePlayer: frame ? { playing: frame.playing } : null,
          },
        ),
        embeddedCount: candidate.embeddedCount,
      };
    }

    if (candidate.inspected.ok) {
      // A previously failed attempt whose condition has since been fixed
      // should not keep showing an old error: the popup is now ready to retry.
      if (this.lastError && RETRYABLE.has(this.lastError.code)) this.lastError = null;
      const preview = {
        source: {
          width: candidate.video.videoWidth,
          height: candidate.video.videoHeight,
        },
        target: {
          width: candidate.inspected.layout.outWidth,
          height: candidate.inspected.layout.outHeight,
        },
        scale: candidate.inspected.layout.scale,
        playing: candidate.playing,
      };
      // Structural failures (no frame, too small, fullscreen…) may disappear
      // on their own. Runtime failures such as DRM, CORS or a slow GPU stay
      // visible until the user tries again or stops the extension.
      return this.inactiveStatus(preview, this.lastError, this.lastError);
    }

    const failure = {
      code: candidate.inspected.code,
      detail: candidate.inspected.detail,
    };
    const error = this.lastError ?? failure;
    return this.inactiveStatus(null, this.lastError ? error : null, error);
  }

  inactiveStatus(preview, error, reason, extra = {}) {
    return {
      ok: true,
      // `enabled` is the user's wish for this page, not the current drawing
      // state: a background tab that lost its video must not look "off".
      enabled: this.desired,
      wanted: this.desired,
      active: false,
      mode: null,
      preferredMode: this.settings.mode,
      sharpness: this.settings.sharpness,
      degraded: false,
      source: preview?.source ?? null,
      output: null,
      reason: reason?.code ?? null,
      detail: reason?.detail,
      error: error ? { code: error.code, detail: error.detail } : null,
      candidate: preview,
      ...extra,
    };
  }

  /** Release resources when a newer version of the content script takes over. */
  dispose() {
    this.disposed = true;
    this.session?.dispose();
    this.session = null;
    this.lastError = null;
  }
}
