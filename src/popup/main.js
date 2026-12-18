import { loadSettings, saveSettings } from '../shared/settings.js';
import { MODE_LABELS, MODE_NOTES, NEURAL_MODES, QUALITY_MODES } from '../core/modes.js';

const $ = (id) => document.getElementById(id);
/** Test hook only: ?auto=0 disables the automatic iframe hand-off. */
const qs = new URLSearchParams(location.search);

/** Reasons that mean "the video is not available right now", not "failed". */
const WAITING = new Set([
  'no-video',
  'no-frame',
  'removed',
  'detached',
  'reconnecting',
  'hidden',
  'fullscreen-video',
  'native-controls',
  'not-needed',
]);

const toggleButton = $('toggle');
const toggleLabel = $('toggle-label');
const statusBox = $('status');
const statusTitle = $('status-title');
const statusDetail = $('status-detail');
const modeSelect = $('mode');
const sharpnessInput = $('sharpness');
const sharpnessValue = $('sharpness-value');
const settingsNote = $('settings-note');
const autoCheckbox = $('auto');
const disableSiteButton = $('disable-site');

let tab = null;
let settings = null;
let status = null;
let injected = false;
let restricted = false;
let busy = false;
let uiError = null;
let configureSequence = 0;
let saveTimer = 0;
let savedSettings = null;
let pollTimer = 0;
let pollFailures = 0;

init().catch((error) => {
  showUiError(accessErrorMessage(error, tab?.url));
  render();
});

async function init() {
  settings = await loadSettings();
  savedSettings = { ...settings };
  paintSettings();
  bindEvents();

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  tab = tabs[0] ?? null;
  restricted = !tab?.id || isRestrictedUrl(tab.url ?? '');
  if (restricted) {
    render();
    return;
  }

  try {
    const response = await send({ type: 'LITE_UPSCALE_STATUS' });
    handleResponse(response);
  } catch {
    // Content scripts are injected only when the user asks for upscaling, so
    // "no receiver" is the normal initial state.
    injected = false;
  }
  render();
}

function bindEvents() {
  toggleButton.addEventListener('click', onToggle);
  modeSelect.addEventListener('change', () => {
    readSettingsFromControls();
    saveNow();
    if (injected) scheduleConfigure();
  });
  sharpnessInput.addEventListener('input', () => {
    settings.sharpness = Number(sharpnessInput.value);
    paintSharpness();
    scheduleSave();
  });
  autoCheckbox.addEventListener('change', onAutoChanged);
  disableSiteButton.addEventListener('click', onDisableSite);
  sharpnessInput.addEventListener('change', () => {
    readSettingsFromControls();
    saveNow();
    if (injected) scheduleConfigure();
  });
}

async function onToggle() {
  if (!tab?.id || restricted || busy) return;
  const wasEnabled = Boolean(status?.enabled);
  const wantEnabled = !wasEnabled;
  setBusy(true);
  uiError = null;
  try {
    await saveNow();
    if (!injected) {
      await injectContent();
      injected = true;
    }
    const response = await send({
      type: 'LITE_UPSCALE_SET_ENABLED',
      enabled: wantEnabled,
      settings,
    });
    handleResponse(response);
  } catch (error) {
    if (isNoReceiverError(error)) {
      injected = false;
      if (wasEnabled) {
        // The page was reloaded or navigated and the old session is gone:
        // present the fresh, plain state rather than an error.
        status = null;
        return;
      }
    }
    status = null;
    showUiError(accessErrorMessage(error, tab?.url));
  } finally {
    setBusy(false);
    render();
  }
}

function readSettingsFromControls() {
  settings.mode = QUALITY_MODES.includes(modeSelect.value) ? modeSelect.value : 'fsr';
  settings.sharpness = Number(sharpnessInput.value);
  paintSharpness();
  paintNote();
}

async function onAutoChanged() {
  settings.auto = autoCheckbox.checked;
  await saveNow();
  disableSiteButton.hidden = !settings.auto;
  // Storage is the source of truth: open tabs react through
  // chrome.storage.onChanged by themselves. The nudge only covers pages whose
  // content script is not running yet (a registration reaches future loads).
  try {
    await chrome.runtime.sendMessage({ type: 'LITE_UPSCALE_NUDGE' });
  } catch {
    // Without the worker the registration still picks the next page loads.
  }
  if (injected) scheduleConfigure();
}

/**
 * Automatic mode applies everywhere; this turns it off for the open page
 * only, without touching the preference (a reload starts it again).
 */
async function onDisableSite() {
  if (!tab?.id || busy) return;
  setBusy(true);
  uiError = null;
  try {
    if (!injected) {
      await injectContent();
      injected = true;
    }
    const response = await send({
      type: 'LITE_UPSCALE_SET_ENABLED',
      enabled: false,
      settings,
    });
    handleResponse(response);
  } catch (error) {
    status = null;
    showUiError(accessErrorMessage(error, tab?.url));
  } finally {
    setBusy(false);
    render();
  }
}

async function scheduleConfigure() {
  const sequence = ++configureSequence;
  try {
    const response = await send({
      type: 'LITE_UPSCALE_CONFIGURE',
      settings,
    });
    if (sequence !== configureSequence) return;
    if (response?.frame !== true) {
      // Nested frames also answer; only the top frame speaks for the page.
      handleResponse(response);
      render();
    }
  } catch {
    // Settings are also sent on the next toggle, so a missed configure is
    // harmless and does not deserve an error in the popup.
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    saveNow();
  }, 120);
}

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const toSave = { ...settings, auto: autoCheckbox.checked };
  settings.auto = toSave.auto;
  if (
    savedSettings &&
    toSave.mode === savedSettings.mode &&
    toSave.sharpness === savedSettings.sharpness &&
    toSave.auto === savedSettings.auto
  ) {
    return;
  }
  try {
    await saveSettings(toSave);
    savedSettings = toSave;
  } catch {
    // Chrome storage can be unavailable in rare policy configurations;
    // the current session still works with the in-memory value.
  }
}

function paintSettings() {
  modeSelect.value = settings.mode;
  sharpnessInput.value = String(settings.sharpness);
  autoCheckbox.checked = settings.auto === true;
  disableSiteButton.hidden = !(settings.auto === true || status?.enabled === true);
  paintSharpness();
  paintNote();
}

function paintSharpness() {
  sharpnessValue.textContent = `${settings.sharpness}%`;
}

function paintNote() {
  const neural = NEURAL_MODES.includes(modeSelect.value);
  const base = MODE_NOTES[modeSelect.value] ?? '';
  settingsNote.textContent = neural
    ? `${base} Резкость добавляется после нейросети. При нехватке GPU режим уступает место FSR.`
    : `${base} При нехватке GPU качество снижается автоматически.`.trim();
  // Sharpening runs after every mode now, including the neural pipelines.
  sharpnessInput.disabled = busy || restricted;
  sharpnessInput.title = '';
}

function setBusy(value) {
  busy = value;
  toggleButton.disabled = value || restricted;
  modeSelect.disabled = value;
  paintNote();
}

async function injectContent() {
  // Every frame: player sites often build the <video> inside a same-origin
  // iframe (anime hosts, embed players), and only that frame can reach it.
  await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    files: ['content.js'],
  });
}

/**
 * @param {{type:string, settings?:{mode:string, sharpness:number}}} message
 */
async function send(message) {
  return chrome.tabs.sendMessage(tab.id, message);
}

/** Ask only the frames nested in the page (the player often lives in one). */
async function sendToFrame(message) {
  return chrome.tabs.sendMessage(tab.id, { ...message, fromTop: false });
}

function handleResponse(response) {
  if (!response) {
    showUiError('Пустой ответ от страницы. Обновите её и попробуйте снова.');
    return;
  }
  injected = true;
  // The popup talks to the top frame. A player inside an same-origin iframe
  // answers for the sub-frame; it has "frame" set if it came from a nested
  // frame instead of the top one.
  if (response.frame === true && !response.ok) {
    return;
  }
  if (response.ok === false) {
    const code = response.error?.code ?? 'content-error';
    showUiError(reasonText(code, undefined, false));
    return;
  }
  status = response;
  if (status.embedded && !status.enabled && !status.error && qs.auto !== '0') {
    // One click sets a video inside a player iframe up (it answers for a
    // sub-frame the top frame cannot see into).
    enableFrame(response.embedded).catch(() => {});
  }
  uiError = null;
  ensurePolling();
}

/**
 * Ask the player iframe to start its own session: every frame of the tab gets
 * the message, and the frame that holds the <video> answers.
 *
 * @param {{src:string}} embedded
 */
async function enableFrame(embedded) {
  if (!tab?.id || busy) return;
  const response = await sendToFrame({
    type: 'LITE_UPSCALE_SET_ENABLED',
    enabled: true,
    focus: true,
    settings,
  });
  if (response?.ok && response.enabled) {
    // The player frame now owns the session: show its state, not the page's.
    status = response;
    uiError = null;
  } else if (response?.ok === false) {
    status = { ...status, embeddedTried: true };
  } else if (embedded.src) {
    status = { ...status, embeddedTried: true };
  }
  render();
}

function showUiError(message) {
  uiError = message;
  status = null;
}

function ensurePolling() {
  if (pollTimer) return;
  // Always poll: automatic mode can start or stop a session on its own while
  // the popup is open, and a stale "off" while the video is upscaled is worse
  // than a cheap status query.
  pollTimer = setInterval(async () => {
    if (!injected || busy || restricted || !tab?.id) return;
    try {
      let response = await send({ type: 'LITE_UPSCALE_STATUS' });
      // When the page shows a player iframe, the video (and its session) is in
      // that frame: ask it too, so a running upscale is not shown as "off".
      if (response?.embedded) {
        const fromFrame = await sendToFrame({ type: 'LITE_UPSCALE_STATUS' }).catch(() => null);
        if (fromFrame?.ok && fromFrame.enabled) response = fromFrame;
      }
      pollFailures = 0;
      if (response?.ok) {
        // Do not replace the state while the user is mid-action; the next
        // poll will pick it up.
        if (!busy) {
          status = response;
          uiError = null;
          render();
        }
      }
    } catch (error) {
      if (isNoReceiverError(error)) {
        pollFailures++;
        if (pollFailures >= 2) {
          // The page was reloaded or navigated and our content script is gone.
          // The popup usually closes at this point; make the reset explicit.
          injected = false;
          status = null;
          pollFailures = 0;
          clearInterval(pollTimer);
          pollTimer = 0;
          render();
        }
      }
    }
  }, status?.enabled ? 1000 : 2500);
}

function render() {
  const enabled = Boolean(status?.enabled);
  autoCheckbox.disabled = busy || restricted;
  // "Forget this site" is useful whenever the extension is on here, whether by
  // a click, the automatic mode or the remembered site.
  disableSiteButton.hidden = restricted || !(settings?.auto || status?.enabled);
  toggleButton.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  toggleLabel.textContent = enabled ? 'Выключить апскейл' : 'Включить апскейл';
  toggleButton.disabled = busy || restricted;
  modeSelect.disabled = busy;
  paintNote();

  const view = describe();
  statusBox.dataset.tone = view.tone;
  statusTitle.textContent = view.title;
  statusDetail.textContent = view.detail;
  statusBox.title = view.hint ?? '';
}

function describe() {
  if (restricted) {
    return {
      tone: 'warn',
      title: 'Страница недоступна',
      detail: 'Браузер не разрешает расширениям работать на служебных страницах и в магазинах расширений. Откройте обычную веб-страницу с видео.',
    };
  }
  if (uiError) {
    return { tone: 'error', title: 'Не удалось', detail: uiError };
  }
  if (!status) {
    return {
      tone: 'idle',
      title: 'Готово к работе',
      detail: 'Нажмите «Включить апскейл» — расширение обработает самое большое видео на странице.',
    };
  }
  if (status.enabled && status.active) {
    const mode = MODE_LABELS[status.mode] ?? status.mode ?? 'апскейл';
    const source = status.source;
    const target = status.output;
    const resolution =
      source && target ? ` · ${source.width}×${source.height} → ${target.width}×${target.height}` : '';
    const degraded = status.degraded ? ', авто' : '';
    const compiling = status.compileProgress > 0;
    return {
      tone: 'active',
      title: compiling ? 'Компиляция нейросети…' : 'Апскейл активен',
      detail: `${mode}${degraded}${resolution}`,
      hint: compiling
        ? 'Шейдеры компилируются по одному, чтобы страница не зависала; пока видео идёт через FSR.'
        : status.degraded
          ? 'Качество снижено автоматически, чтобы видео не тормозило.'
          : '',
    };
  }
  if (status.enabled && !status.active) {
    const reason = status.error?.code ?? status.reason ?? 'error';
    // The video may be gone for a moment (background tab, ad, player rebuild):
    // say that it will come back instead of looking like a failure.
    const waiting = WAITING.has(reason);
    return {
      tone: waiting ? 'warn' : 'error',
      title: waiting ? 'Ждём видео' : 'Апскейл на паузе',
      detail: reasonText(reason, status.error?.detail ?? status.detail, true),
      hint: waiting
        ? 'Включится само, как только на странице появится видео с кадром — ничего нажимать не нужно.'
        : '',
    };
  }
  if (status.error) {
    return {
      tone: 'error',
      title: 'Не удалось',
      detail: reasonText(status.error.code, status.error.detail, false),
      hint: status.error.detail,
    };
  }
  if (status.candidate) {
    const c = status.candidate;
    return {
      tone: 'ready',
      title: 'Видео найдено',
      detail: `${c.source.width}×${c.source.height} → ${c.target.width}×${c.target.height}. Нажмите «Включить апскейл».`,
    };
  }
  if (status.reason) {
    return {
      tone: 'warn',
      title: reasonTitle(status.reason),
      detail: reasonText(status.reason, status.detail, false),
    };
  }
  return {
    tone: 'idle',
    title: 'Готово к работе',
    detail: 'Нажмите «Включить апскейл» — расширение обработает самое большое видео на странице.',
  };
}

function reasonTitle(code) {
  if (code === 'no-video' || code === 'no-frame' || code === 'hidden') return 'Видео не найдено';
  if (code === 'not-needed') return 'Апскейл не нужен';
  return 'Пока не получится';
}

function reasonText(code, detail, suspended) {
  switch (code) {
    case 'no-video':
      return 'На странице не найдено видимое видео. Запустите ролик и попробуйте снова.';
    case 'no-frame':
      return suspended
        ? 'Видео ещё не загрузило кадр. Апскейл продолжится автоматически, когда кадр появится.'
        : 'Видео ещё не загрузило первый кадр. Запустите воспроизведение и попробуйте снова.';
    case 'not-needed':
      return suspended
        ? 'Видео сейчас показывается в полном разрешении — апскейл не нужен. Разверните его, и обработка продолжится.'
        : 'Видео уже показывается в полном разрешении. Разверните его или включите полный экран и попробуйте снова.';
    case 'hidden':
      return 'Видео сейчас скрыто или свёрнуто.';
    case 'too-small':
      return 'Видео слишком маленькое — апскейлить нечего.';
    case 'fullscreen-video':
      return suspended
        ? 'Видео открыто в собственном полноэкранном режиме. После выхода апскейл продолжится.'
        : 'Видео открыто в собственном полноэкранном режиме. Выйдите из него и попробуйте снова.';
    case 'transform':
      return 'Видео сейчас масштабировано или повёрнуто CSS-трансформацией — этот случай пока не поддерживается.';
    case 'position':
      return 'Видео закреплено на странице (sticky) — этот случай пока не поддерживается.';
    case 'drm':
      return 'Поток защищён DRM (Netflix, Disney+ и похожие сервисы). Браузер не отдаёт такие кадры для обработки.';
    case 'cross-origin':
      return 'Видео приходит с другого домена без CORS — браузер запрещает читать его кадры. Попробуйте другое видео или сайт.';
    case 'webgl':
      return 'WebGL2 недоступен или GPU не дал создать контекст. Закройте тяжёлые вкладки и попробуйте снова.';
    case 'source-too-large':
      return detail
        ? `Исходное видео (${detail}) больше максимального размера текстуры, который поддерживает GPU.`
        : 'Исходное видео больше максимального размера текстуры, который поддерживает GPU.';
    case 'render-error':
      return 'Не удалось отрисовать кадр. Попробуйте выключить и снова включить апскейл.';
    case 'context-lost':
      return 'Контекст WebGL был потерян. Включите апскейл ещё раз.';
    case 'gpu-slow':
      return 'GPU не справляется даже с самым лёгким режимом. Апскейл остановлен, чтобы видео не тормозило.';
    case 'removed':
      return 'Видео исчезло со страницы. Нажмите «Включить», чтобы найти новое.';
    case 'detached':
      return 'Видео временно исчезло со страницы — апскейл вернётся, если оно появится снова.';
    case 'reconnecting':
      return 'Видео временно пропало из плеера (реклама, смена качества, перезагрузка плеера). Апскейл вернётся автоматически, как только кадр появится снова.';
    case 'native-controls':
      return 'Сайт включил собственные стандартные элементы управления — апскейл приостановлен, чтобы они оставались видны. Когда сайт их скроет, обработка продолжится.';
    case 'error':
    case 'content-error':
    case 'bad-message':
      return 'Внутренняя ошибка расширения. Попробуйте выключить и снова включить апскейл.';
    default:
      return typeof detail === 'string' && detail
        ? `Не получилось: ${detail}`
        : 'Не получилось запустить апскейл. Попробуйте ещё раз.';
  }
}

function accessErrorMessage(error, url) {
  const text = String(error?.message ?? error ?? '');
  if (/^file:\/\//i.test(url ?? '') || /file:\/\//i.test(text)) {
    return 'Для локальных файлов включите «Доступ к файлам» в настройках расширения и повторите попытку.';
  }
  if (
    /Cannot access|chrome:\/\/|chrome-extension:\/\/|edge:\/\/|about:|Extensions gallery|Web Store|Receiving end|message port|No tab with id/i.test(
      text,
    )
  ) {
    return 'Браузер не разрешил запуск на этой странице. Откройте обычную веб-страницу с видео и попробуйте снова.';
  }
  return 'Не удалось запустить расширение на этой странице. Обновите страницу и попробуйте снова.';
}

function isRestrictedUrl(url) {
  if (!url) return false;
  return (
    /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|safari-web-extension):/i.test(url) ||
    /^https:\/\/chromewebstore\.google\.com\//i.test(url) ||
    /^https:\/\/chrome\.google\.com\/webstore/i.test(url) ||
    /^https:\/\/microsoftedge\.microsoft\.com\/addons/i.test(url)
  );
}

function isNoReceiverError(error) {
  const text = String(error?.message ?? error ?? '');
  return /Receiving end does not exist|Could not establish connection/i.test(text);
}
