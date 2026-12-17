/*
 * Content script (document_start). Mirrors saved settings onto <html> data
 * attributes, then keeps the feed controller in sync with X's single-page
 * navigation, DOM updates, and scrolling. All work is coalesced into at most
 * one sync per animation frame.
 */
(function () {
  "use strict";

  const State =
    globalThis.XNewspaperState ||
    (typeof require === "function" ? require("./state.js") : undefined);
  const Feed =
    globalThis.XNewspaperFeed ||
    (typeof require === "function" ? require("./feed.js") : undefined);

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
    let loaded = false;
    let disposed = false;
    // Changes that arrive while the initial load is in flight win over its snapshot.
    let pendingChanges = {};

    const controller = Feed.createFeedController({ doc, win, getSettings: () => current });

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

    function handleChange(changes, areaName) {
      if (areaName !== "sync" || disposed) return;
      if (!loaded) {
        Object.assign(pendingChanges, State.pickChangedValues(changes));
        return;
      }
      const next = State.extractChangedSettings(changes, current);
      if (!next) return;
      apply(next);
      syncNow();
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

    const ready = State.loadSettings(storage.sync).then((stored) => {
      if (disposed) return { ...current };
      loaded = true;
      apply(State.normalizeSettings({ ...stored, ...pendingChanges }));
      pendingChanges = {};
      syncNow();
      return { ...current };
    });

    function dispose() {
      if (disposed) return;
      disposed = true;
      storage.onChanged.removeListener(handleChange);
      if (observer) observer.disconnect();
      for (const [target, type, listener, options] of windowEvents) {
        target.removeEventListener(type, listener, options);
      }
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
