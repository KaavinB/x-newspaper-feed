/*
 * Content script (document_start). Mirrors saved settings onto <html> data
 * attributes, keeps the saved editions in step with other tabs, and keeps the
 * feed controller in sync with X's single-page navigation, DOM updates, and
 * scrolling. Page activity is coalesced into at most one sync per animation frame.
 */
(function () {
  "use strict";

  const State =
    globalThis.XNewspaperState ||
    (typeof require === "function" ? require("./state.js") : undefined);
  const Edition =
    globalThis.XNewspaperEdition ||
    (typeof require === "function" ? require("./edition.js") : undefined);
  const Feed =
    globalThis.XNewspaperFeed ||
    (typeof require === "function" ? require("./feed.js") : undefined);

  /* Moves the countdown along, and notices the window ending, while the page is idle. */
  const EDITION_TICK_MS = 60000;

  /* Feeds are masked until storage has loaded, but never for longer than this. */
  const LOAD_MASK_TIMEOUT_MS = 1500;
  const FEED_ROUTES = Object.freeze(["home", "list", "redirect-list"]);

  const OBSERVER_OPTIONS = Object.freeze({
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-selected"],
  });

  function createFrameScheduler(win, callback) {
    let pending = null;
    const useFrame = typeof win.requestAnimationFrame === "function";

    function run() {
      pending = null;
      callback();
    }

    return {
      schedule() {
        if (pending !== null) return;
        pending = useFrame ? { frame: win.requestAnimationFrame(run) } : { timer: setTimeout(run, 16) };
      },
      cancel() {
        if (pending === null) return;
        if (pending.frame !== undefined && typeof win.cancelAnimationFrame === "function") {
          win.cancelAnimationFrame(pending.frame);
        } else if (pending.timer !== undefined) {
          clearTimeout(pending.timer);
        }
        pending = null;
      },
    };
  }

  function initContent({ chromeApi, win, doc }) {
    const storage = chromeApi.storage;
    const rootEl = doc.documentElement;

    let current = State.normalizeSettings(null);
    let editions = {};
    let loaded = false;
    let disposed = false;
    // Changes that arrive while the initial load is in flight win over its snapshot.
    let pendingChanges = {};
    let pendingEditionChanges = {};
    let loadMaskTimer = null;

    function clearLoadMask() {
      if (loadMaskTimer !== null && typeof win.clearTimeout === "function") win.clearTimeout(loadMaskTimer);
      loadMaskTimer = null;
      delete rootEl.dataset.xnfLoading;
    }

    /* Keeps live posts from flashing up before a saved edition can replace them. */
    function maskWhileLoading() {
      const route = State.classifyRoute(win.location.pathname, State.DEFAULT_SETTINGS);
      if (!FEED_ROUTES.includes(route.kind)) return;
      rootEl.dataset.xnfLoading = "true";
      if (typeof win.setTimeout === "function") {
        loadMaskTimer = win.setTimeout(clearLoadMask, LOAD_MASK_TIMEOUT_MS);
      }
    }

    maskWhileLoading();

    /* Without storage.local, editions last until the page is reloaded. */
    async function loadStoredEditions() {
      return storage.local ? Edition.loadEditions(storage.local) : {};
    }

    /* Each feed is stored on its own, so a tab never overwrites a feed another tab is saving. */
    function saveEdition(feedKey, edition) {
      editions = { ...editions, [feedKey]: edition };
      if (storage.local) Edition.saveFeedEdition(storage.local, feedKey, edition);
    }

    function clearEdition(feedKey) {
      editions = { ...editions };
      delete editions[feedKey];
      if (storage.local) Edition.clearFeedEdition(storage.local, feedKey);
    }

    const controller = Feed.createFeedController({
      doc,
      win,
      getSettings: () => current,
      getEditions: () => editions,
      saveEdition,
      clearEdition,
    });

    function syncNow() {
      if (!disposed && loaded) controller.sync();
    }

    const scheduler = createFrameScheduler(win, syncNow);
    const scheduleSync = () => {
      if (!disposed && loaded) scheduler.schedule();
    };

    function apply(settings) {
      current = settings;
      State.applySettingsToRoot(rootEl, current);
    }

    function handleEditionsChange(changes) {
      if (!loaded) {
        Object.assign(pendingEditionChanges, changes);
        return;
      }
      const next = Edition.extractChangedEditions(changes, editions);
      if (!next) return;
      editions = next;
      syncNow();
    }

    function handleSettingsChange(changes) {
      if (!loaded) {
        Object.assign(pendingChanges, State.pickChangedValues(changes));
        return;
      }
      const next = State.extractChangedSettings(changes, current);
      if (!next) return;
      apply(next);
      syncNow();
    }

    function handleChange(changes, areaName) {
      if (disposed) return;
      if (areaName === "sync") handleSettingsChange(changes);
      if (areaName === "local") handleEditionsChange(changes);
    }

    storage.onChanged.addListener(handleChange);

    const observer =
      typeof win.MutationObserver === "function" ? new win.MutationObserver(scheduleSync) : null;
    if (observer) observer.observe(rootEl, OBSERVER_OPTIONS);

    const windowEvents = [
      [win, "popstate", scheduleSync, false],
      [win, "scroll", scheduleSync, { passive: true }],
      [win, "resize", scheduleSync, { passive: true }],
    ];
    if (typeof doc.addEventListener === "function") {
      windowEvents.push([doc, "load", scheduleSync, true]);
    }
    if (win.navigation && typeof win.navigation.addEventListener === "function") {
      windowEvents.push([win.navigation, "navigate", scheduleSync, false]);
      windowEvents.push([win.navigation, "navigatesuccess", scheduleSync, false]);
    }
    for (const [target, type, listener, options] of windowEvents) {
      target.addEventListener(type, listener, options);
    }

    const ticker =
      typeof win.setInterval === "function" ? win.setInterval(scheduleSync, EDITION_TICK_MS) : null;

    const ready = Promise.all([State.loadSettings(storage.sync), loadStoredEditions()]).then(([stored, saved]) => {
      if (disposed) return { ...current };
      loaded = true;
      apply(State.normalizeSettings({ ...stored, ...pendingChanges }));
      pendingChanges = {};
      editions = Edition.extractChangedEditions(pendingEditionChanges, saved) || saved;
      pendingEditionChanges = {};
      clearLoadMask();
      syncNow();
      return { ...current };
    });

    function dispose() {
      if (disposed) return;
      disposed = true;
      clearLoadMask();
      storage.onChanged.removeListener(handleChange);
      if (observer) observer.disconnect();
      for (const [target, type, listener, options] of windowEvents) {
        target.removeEventListener(type, listener, options);
      }
      if (ticker !== null && typeof win.clearInterval === "function") win.clearInterval(ticker);
      scheduler.cancel();
      controller.reset();
    }

    return {
      ready,
      getSettings: () => ({ ...current }),
      controller,
      dispose,
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { initContent };
  } else if (globalThis.chrome && chrome.storage && document.documentElement) {
    initContent({ chromeApi: chrome, win: window, doc: document });
  }
})();
