/*
 * Shared settings and routing logic for the content script, the popup, and
 * Node tests. Loaded as a classic script: exposes `globalThis.XNewspaperState`
 * in the browser and `module.exports` under Node.
 */
(function (root) {
  "use strict";

  const LOG_PREFIX = "[X Newspaper Feed]";

  const FEED_MODES = Object.freeze(["following", "list"]);
  const MIN_TWEET_LIMIT = 1;
  const MAX_TWEET_LIMIT = 100;
  /* 0 turns the saved edition off, so every reload shows fresh posts. */
  const MIN_WINDOW_HOURS = 0;
  const MAX_WINDOW_HOURS = 24;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    feedMode: "following",
    listId: "",
    tweetLimit: 10,
    editionWindowHours: 5,
    hideTrending: true,
  });
  const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS));

  const NUMERIC_ID = /^\d{1,25}$/;
  const COMPOSER_PATH = /^\/compose\/(?:post|tweet)(?:\/|$)/i;
  const LIST_URL =
    /^(?:https?:\/\/)?(?:(?:www\.|mobile\.)?(?:x|twitter)\.com)?\/?i\/lists\/(\d{1,25})(?:\/(?:members|followers|info))?\/?(?:[?#].*)?$/i;

  /* Extracts the numeric List ID from a List URL, path, or bare ID. Returns "" when invalid. */
  function parseListId(input) {
    let text;
    if (typeof input === "string") text = input.trim();
    else if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) {
      text = String(input);
    } else return "";

    if (NUMERIC_ID.test(text)) return text;
    const match = LIST_URL.exec(text);
    return match ? match[1] : "";
  }

  /* Reads a number or numeric string. Returns NaN for anything else. */
  function toNumber(value) {
    if (typeof value === "number") return value;
    if (typeof value === "string" && value.trim() !== "") return Number(value);
    return NaN;
  }

  function clampInteger(value, min, max, fallback) {
    const number = toNumber(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  }

  /* Coerces to an integer in [1, 100], falling back to the default for non-numeric input. */
  function clampTweetLimit(value) {
    return clampInteger(value, MIN_TWEET_LIMIT, MAX_TWEET_LIMIT, DEFAULT_SETTINGS.tweetLimit);
  }

  /* Coerces to an integer in [0, 24], falling back to the default for non-numeric input. */
  function clampWindowHours(value) {
    return clampInteger(value, MIN_WINDOW_HOURS, MAX_WINDOW_HOURS, DEFAULT_SETTINGS.editionWindowHours);
  }

  /* Returns the sanitized value for a setting, or undefined when `value` is unusable. */
  function sanitizeSetting(key, value) {
    switch (key) {
      case "enabled":
      case "hideTrending":
        return typeof value === "boolean" ? value : undefined;
      case "feedMode":
        return FEED_MODES.includes(value) ? value : undefined;
      case "listId": {
        if (value === "") return "";
        const parsed = parseListId(value);
        return parsed === "" ? undefined : parsed;
      }
      case "tweetLimit":
        return Number.isFinite(toNumber(value)) ? clampTweetLimit(value) : undefined;
      case "editionWindowHours":
        return Number.isFinite(toNumber(value)) ? clampWindowHours(value) : undefined;
      default:
        return undefined;
    }
  }

  function withDefault(key, value) {
    const sanitized = sanitizeSetting(key, value);
    return sanitized === undefined ? DEFAULT_SETTINGS[key] : sanitized;
  }

  function normalizeSettings(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const settings = {};
    for (const key of SETTING_KEYS) settings[key] = withDefault(key, source[key]);
    return settings;
  }

  function pickKnownSettings(partial) {
    const picked = {};
    if (!partial || typeof partial !== "object") return picked;
    for (const key of SETTING_KEYS) {
      if (!(key in partial)) continue;
      const sanitized = sanitizeSetting(key, partial[key]);
      if (sanitized !== undefined) picked[key] = sanitized;
    }
    return picked;
  }

  function trimTrailingSlashes(pathname) {
    const path = typeof pathname === "string" && pathname !== "" ? pathname : "/";
    const trimmed = path.replace(/\/+$/, "");
    return trimmed === "" ? "/" : trimmed;
  }

  /*
   * Decides how the content script treats a page:
   *   redirect-list — home while a List is configured; go to the List instead.
   *   home          — the Following home timeline (capped).
   *   list          — a List timeline (capped).
   *   overlay       — the post composer, a modal over whichever page is already open.
   *   passthrough   — anything else (status pages, search, DMs, profiles…); left untouched.
   */
  function classifyRoute(pathname, settings) {
    const path = trimTrailingSlashes(pathname);

    if (path === "/" || path.toLowerCase() === "/home") {
      const { feedMode, listId } = normalizeSettings(settings);
      if (feedMode === "list" && listId) {
        return { kind: "redirect-list", targetPath: `/i/lists/${listId}` };
      }
      return { kind: "home" };
    }

    const listMatch = /^\/i\/lists\/(\d+)$/.exec(path);
    if (listMatch) return { kind: "list", listId: listMatch[1] };

    if (COMPOSER_PATH.test(path)) return { kind: "overlay" };

    return { kind: "passthrough" };
  }

  function applySettingsToRoot(rootEl, settings) {
    if (!rootEl || !rootEl.dataset) return;
    const normalized = normalizeSettings(settings);
    rootEl.dataset.xnfEnabled = normalized.enabled ? "on" : "off";
    rootEl.dataset.xnfHideTrending = normalized.hideTrending ? "on" : "off";
  }

  function readLastError() {
    const runtime = root.chrome && root.chrome.runtime;
    return runtime ? runtime.lastError : undefined;
  }

  function toError(value) {
    if (value instanceof Error) return value;
    const message = value && typeof value.message === "string" ? value.message : String(value);
    return new Error(message);
  }

  /*
   * Calls a chrome.storage method with a callback, while also accepting
   * implementations that return a promise instead. Settles exactly once.
   */
  function callStorage(storageArea, method, argument) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        if (error) reject(toError(error));
        else resolve(value);
      };

      if (!storageArea || typeof storageArea[method] !== "function") {
        settle(new Error(`storage.${method} is unavailable`));
        return;
      }

      try {
        const returned = storageArea[method](argument, (value) => {
          settle(readLastError() || null, value);
        });
        if (returned && typeof returned.then === "function") {
          returned.then(
            (value) => settle(null, value),
            (error) => settle(error || new Error(`storage.${method} failed`))
          );
        }
      } catch (error) {
        settle(error);
      }
    });
  }

  /* Resolves to normalized settings; falls back to defaults if storage fails. */
  async function loadSettings(storageArea) {
    try {
      const stored = await callStorage(storageArea, "get", { ...DEFAULT_SETTINGS });
      return normalizeSettings(stored);
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not load settings, using defaults.`, error);
      return normalizeSettings(null);
    }
  }

  /* Persists the valid known keys from `partial`. Resolves to { ok, error? }; never rejects. */
  async function saveSettings(storageArea, partial) {
    const values = pickKnownSettings(partial);
    if (Object.keys(values).length === 0) return { ok: true };
    try {
      await callStorage(storageArea, "set", values);
      return { ok: true };
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not save settings.`, error);
      return { ok: false, error };
    }
  }

  /*
   * Returns the new value of every known setting present in a
   * chrome.storage.onChanged `changes` object. Removed or invalid values revert to defaults.
   */
  function pickChangedValues(changes) {
    const values = {};
    if (!changes || typeof changes !== "object") return values;
    for (const key of Object.keys(changes)) {
      if (!SETTING_KEYS.includes(key)) continue;
      const change = changes[key];
      values[key] = withDefault(key, change && typeof change === "object" ? change.newValue : undefined);
    }
    return values;
  }

  /* Returns the merged settings, or null when no known setting changed. */
  function extractChangedSettings(changes, current) {
    const changed = pickChangedValues(changes);
    if (Object.keys(changed).length === 0) return null;
    return normalizeSettings({ ...normalizeSettings(current), ...changed });
  }

  const api = Object.freeze({
    DEFAULT_SETTINGS,
    SETTING_KEYS,
    FEED_MODES,
    MIN_TWEET_LIMIT,
    MAX_TWEET_LIMIT,
    MIN_WINDOW_HOURS,
    MAX_WINDOW_HOURS,
    parseListId,
    clampTweetLimit,
    clampWindowHours,
    normalizeSettings,
    classifyRoute,
    applySettingsToRoot,
    callStorage,
    loadSettings,
    saveSettings,
    pickChangedValues,
    extractChangedSettings,
  });

  root.XNewspaperState = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(globalThis);
