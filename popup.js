(function () {
  "use strict";

  const State =
    globalThis.XNewspaperState ||
    (typeof require === "function" ? require("./state.js") : undefined);

  const PRESET_LIMITS = Object.freeze([10, 15, 20]);
  const WHOLE_NUMBER = /^\d+$/;

  const LIST_MESSAGES = Object.freeze({
    hint: "Paste a List link to read it instead of Following.",
    error: "That doesn't look like an X List URL or ID.",
    saveFailed: "Couldn't save the List. Try again.",
    ok: (listId) => `Reading List ${listId}.`,
  });

  function initPopup({ doc, chromeApi }) {
    const storageArea = chromeApi.storage.sync;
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
      limitInput: byId("limit-input"),
      trending: byId("toggle-trending"),
      presets: PRESET_LIMITS.map((limit) => ({ limit, button: byId(`preset-${limit}`) })),
    };

    let current = State.normalizeSettings(null);

    function render() {
      el.enabled.checked = current.enabled;
      el.enabled.disabled = false;
      el.badge.textContent = current.enabled ? "Active" : "Paused";
      el.badge.dataset.state = current.enabled ? "active" : "paused";
      el.controls.disabled = !current.enabled;

      el.modeFollowing.checked = current.feedMode === "following";
      el.modeList.checked = current.feedMode === "list";
      el.listField.hidden = current.feedMode !== "list";

      for (const { limit, button } of el.presets) {
        button.setAttribute("aria-pressed", String(limit === current.tweetLimit));
      }
      el.limitInput.value = String(current.tweetLimit);
      el.trending.checked = current.hideTrending;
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
    function handleLimitInput() {
      const raw = String(el.limitInput.value).trim();
      if (!WHOLE_NUMBER.test(raw)) return Promise.resolve({ ok: false, invalid: true });
      const limit = Number(raw);
      if (limit < State.MIN_TWEET_LIMIT || limit > State.MAX_TWEET_LIMIT) {
        return Promise.resolve({ ok: false, invalid: true });
      }
      if (limit === current.tweetLimit) return Promise.resolve({ ok: true });
      return update({ tweetLimit: limit });
    }

    /* On commit, out-of-range numbers are clamped and blanks restore the saved value. */
    function handleLimitChange() {
      const raw = String(el.limitInput.value).trim();
      const limit = raw === "" || !Number.isFinite(Number(raw)) ? current.tweetLimit : State.clampTweetLimit(raw);
      if (limit === current.tweetLimit) {
        render();
        return Promise.resolve({ ok: true });
      }
      return update({ tweetLimit: limit });
    }

    const ready = State.loadSettings(storageArea).then((stored) => {
      current = stored;
      el.listInput.value = current.listId;
      render();
      renderListFeedback();

      el.enabled.addEventListener("change", () => update({ enabled: el.enabled.checked }));
      el.modeFollowing.addEventListener("change", handleModeChange);
      el.modeList.addEventListener("change", handleModeChange);
      el.listInput.addEventListener("input", handleListInput);
      el.limitInput.addEventListener("input", handleLimitInput);
      el.limitInput.addEventListener("change", handleLimitChange);
      for (const { limit, button } of el.presets) {
        button.addEventListener("click", () => update({ tweetLimit: limit }));
      }
      el.trending.addEventListener("change", () => update({ hideTrending: el.trending.checked }));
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
