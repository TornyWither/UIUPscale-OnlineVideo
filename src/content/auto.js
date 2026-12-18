// Injected by the background worker into pages that have videos while
// "use automatically" is on. It records the tab and the settings so the
// content bundle (injected right after) can arm the automatic scan before a
// single video frame of the page is drawn. It does nothing else.
(() => {
  const payload = globalThis.__liteUpscaleAutoBoot || {};
  globalThis.__liteUpscaleAutoBoot = payload;
})();
