(function () {
  "use strict";

  const State =
    globalThis.XNewspaperState ||
    (typeof require === "function" ? require("./state.js") : undefined);

  const PRESET_LIMITS = Object.freeze([10, 15, 20]);
  const PRESET_WINDOW_HOURS = Object.freeze([1, 3, 5, 12]);
  const WHOLE_NUMBER = /^\d+$/;

  /* How often the saved-edition countdown refreshes while the popup stays open. */
  const EDITION_REFRESH_MS = 15000;

  const LIST_MESSAGES = Object.freeze({
    hint: "Paste a List link to read it instead of Following.",
    error: "That doesn't look like an X List URL or ID.",
    saveFailed: "Couldn't save the List. Try again.",
    ok: (listId) => `Reading List ${listId}.`,
  });

  const WINDOW_MESSAGES = Object.freeze({
    off: "Window off — reloading fetches fresh posts.",
    idle: (hours) => `Same posts stay locked for ${hours}h across reloads.`,
    locked: ({ shown, limit, remaining, clock }) =>
      `Locked (${shown}/${limit} posts) · next in ${remaining} (at ${clock})`,
    filling: ({ shown, limit, remaining, clock }) =>
      `Filling (${shown}/${limit} posts) · window ends in ${remaining} (at ${clock})`,
  });

  function initPopup({ doc, chromeApi }) {
    const Edition = globalThis.XNewspaperEdition;
    const storageArea = chromeApi.storage.sync;
    const editionArea = chromeApi.storage.local;
    const byId = (id) => doc.getElementById(id);
    const el = {
      enabled: byId("toggle-enabled"),
      badge: byId("status-badge"),
      controls: byId("feed-controls"),
      modeFollowing: byId("mode-following"),
      modeList: byId("mode-list"),
      listField: byId("list-field"),
      listInput: byId("list-input"),
      listFeedback: byId("list-feedback"),
      windowStatus: byId("window-status"),
      trending: byId("toggle-trending"),
    };

    const numberSettings = [
      {
        key: "tweetLimit",
        input: byId("limit-input"),
        presets: PRESET_LIMITS.map((value) => ({ value, button: byId(`preset-${value}`) })),
        min: State.MIN_TWEET_LIMIT,
        max: State.MAX_TWEET_LIMIT,
        clamp: State.clampTweetLimit,
      },
      {
        key: "editionWindowHours",
        input: byId("window-input"),
        presets: PRESET_WINDOW_HOURS.map((value) => ({ value, button: byId(`window-preset-${value}`) })),
        min: State.MIN_WINDOW_HOURS,
        max: State.MAX_WINDOW_HOURS,
        clamp: State.clampWindowHours,
      },
    ];

    let current = State.normalizeSettings(null);
    let editions = {};

    function render() {
      el.enabled.checked = current.enabled;
      el.enabled.disabled = false;
      el.badge.textContent = current.enabled ? "Active" : "Paused";
      el.badge.dataset.state = current.enabled ? "active" : "paused";
      el.controls.disabled = !current.enabled;

      el.modeFollowing.checked = current.feedMode === "following";
      el.modeList.checked = current.feedMode === "list";
      el.listField.hidden = current.feedMode !== "list";

      for (const { key, input, presets } of numberSettings) {
        for (const { value, button } of presets) {
          button.setAttribute("aria-pressed", String(value === current[key]));
        }
        input.value = String(current[key]);
      }
      el.trending.checked = current.hideTrending;
      renderWindowStatus();
    }

    function showWindowStatus(state, message) {
      el.windowStatus.dataset.state = state;
      // Unchanged text is left alone so the live region is not re-announced on every refresh.
      if (el.windowStatus.textContent !== message) el.windowStatus.textContent = message;
    }

    function renderWindowStatus() {
      const hours = current.editionWindowHours;
      if (hours === 0) return showWindowStatus("hint", WINDOW_MESSAGES.off);

      const feedKey = current.feedMode === "list" && current.listId ? `list:${current.listId}` : "home";
      const edition = editions[feedKey];
      const nowMs = Date.now();
      if (!edition || !Edition.isEditionActive(edition, hours, nowMs)) {
        return showWindowStatus("hint", WINDOW_MESSAGES.idle(hours));
      }

      const limit = current.tweetLimit;
      const expiresAt = Edition.getEditionExpiresAt(edition, hours);
      const progress = {
        shown: Math.min(edition.posts.length, limit),
        limit,
        remaining: Edition.formatTimeRemaining(expiresAt - nowMs),
        clock: Edition.formatUnlockClock(expiresAt),
      };
      if (Edition.isEditionSealed(edition, limit, hours, nowMs)) {
        return showWindowStatus("ok", WINDOW_MESSAGES.locked(progress));
      }
      return showWindowStatus("hint", WINDOW_MESSAGES.filling(progress));
    }

    /* Resolves to no editions when edition.js or chrome.storage.local is unavailable. */
    async function readEditions() {
      return Edition && editionArea ? Edition.loadEditions(editionArea, Date.now()) : {};
    }

    async function refreshEditions() {
      editions = await readEditions();
      renderWindowStatus();
    }

    function showListFeedback(state, message) {
      el.listFeedback.dataset.state = state;
      el.listFeedback.textContent = message;
      el.listInput.setAttribute("aria-invalid", String(state === "error"));
    }

    function renderListFeedback() {
      const raw = el.listInput.value.trim();
      if (raw === "") return showListFeedback("hint", LIST_MESSAGES.hint);
      const listId = State.parseListId(raw);
      if (listId) return showListFeedback("ok", LIST_MESSAGES.ok(listId));
      return showListFeedback("error", LIST_MESSAGES.error);
    }

    async function update(partial) {
      const previous = current;
      current = State.normalizeSettings({ ...current, ...partial });
      render();
      const result = await State.saveSettings(storageArea, partial);
      if (!result.ok) {
        current = previous;
        render();
      }
      return result;
    }

    async function handleModeChange() {
      const feedMode = el.modeList.checked ? "list" : "following";
      const partial = { feedMode };
      const typedId = State.parseListId(el.listInput.value);
      if (feedMode === "list" && typedId && typedId !== current.listId) partial.listId = typedId;

      const result = await update(partial);
      if (result.ok && feedMode === "list" && !current.listId && typeof el.listInput.focus === "function") {
        el.listInput.focus();
      }
      return result;
    }

    async function handleListInput() {
      renderListFeedback();
      const raw = el.listInput.value.trim();
      const listId = raw === "" ? "" : State.parseListId(raw);
      if (raw !== "" && !listId) return { ok: false, invalid: true };
      if (listId === current.listId) return { ok: true };

      const result = await update({ listId });
      if (!result.ok) showListFeedback("error", LIST_MESSAGES.saveFailed);
      return result;
    }

    /* Saves while typing once the value is a whole number in range. */
    function handleNumberInput({ key, input, min, max }) {
      const raw = String(input.value).trim();
      if (!WHOLE_NUMBER.test(raw)) return Promise.resolve({ ok: false, invalid: true });
      const value = Number(raw);
      if (value < min || value > max) return Promise.resolve({ ok: false, invalid: true });
      if (value === current[key]) return Promise.resolve({ ok: true });
      return update({ [key]: value });
    }

    /* On commit, out-of-range numbers are clamped and blanks restore the saved value. */
    function handleNumberChange({ key, input, clamp }) {
      const raw = String(input.value).trim();
      const value = raw === "" || !Number.isFinite(Number(raw)) ? current[key] : clamp(raw);
      if (value === current[key]) {
        render();
        return Promise.resolve({ ok: true });
      }
      return update({ [key]: value });
    }

    const ready = Promise.all([State.loadSettings(storageArea), readEditions()]).then(([stored, saved]) => {
      current = stored;
      editions = saved;
      el.listInput.value = current.listId;
      render();
      renderListFeedback();

      el.enabled.addEventListener("change", () => update({ enabled: el.enabled.checked }));
      el.modeFollowing.addEventListener("change", handleModeChange);
      el.modeList.addEventListener("change", handleModeChange);
      el.listInput.addEventListener("input", handleListInput);
      for (const setting of numberSettings) {
        setting.input.addEventListener("input", () => handleNumberInput(setting));
        setting.input.addEventListener("change", () => handleNumberChange(setting));
        for (const { value, button } of setting.presets) {
          button.addEventListener("click", () => update({ [setting.key]: value }));
        }
      }
      el.trending.addEventListener("change", () => update({ hideTrending: el.trending.checked }));
      if (doc.defaultView) doc.defaultView.setInterval(refreshEditions, EDITION_REFRESH_MS);
      return { ...current };
    });

    return { ready, getSettings: () => ({ ...current }) };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { initPopup };
  } else {
    initPopup({ doc: document, chromeApi: chrome });
  }
})();
