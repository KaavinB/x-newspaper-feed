/*
 * Feed logic for the content script: locks the home timeline to Following,
 * caps the timeline at a fixed number of posts, and renders the end card.
 * Every function takes its DOM (`doc`, `win`) as an argument so it can run
 * against lightweight mock DOMs under Node. Loaded as a classic script:
 * exposes `globalThis.XNewspaperFeed` in the browser and `module.exports` under Node.
 */
(function (root) {
  "use strict";

  const State =
    root.XNewspaperState || (typeof require === "function" ? require("./state.js") : undefined);

  const LOG_PREFIX = "[X Newspaper Feed]";

  const SELECTORS = Object.freeze({
    primaryColumn: '[data-testid="primaryColumn"]',
    timeline: '[data-testid="primaryColumn"] [aria-label^="Timeline:"]',
    timelineFallback: '[data-testid="primaryColumn"] section[role="region"]',
    cell: '[data-testid="cellInnerDiv"]',
    tweet: 'article[data-testid="tweet"]',
    statusLink: 'a[href*="/status/"]',
    tweetHeader: '[data-testid="User-Name"]',
    tweetText: '[data-testid="tweetText"]',
    progressbar: '[role="progressbar"]',
    tab: '[role="tablist"] [role="tab"]',
    blocked: "[data-xnf-blocked]",
  });

  const END_CARD_ID = "xnf-end-card";
  const END_CARD_LINKS = Object.freeze([
    ["Search", "/search"],
    ["Messages", "/messages"],
    ["Bookmarks", "/i/bookmarks"],
  ]);

  /* The For You -> Following click is retried at most this often, this many times. */
  const SWITCH_RETRY_MS = 800;
  const MAX_SWITCH_ATTEMPTS = 3;

  /* Stops a reload loop if X ever bounces the List page back to /home. */
  const REDIRECT_GUARD_KEY = "xnf:list-redirects";
  const REDIRECT_WINDOW_MS = 10000;
  const MAX_REDIRECTS_PER_WINDOW = 3;

  const STATUS_ID = /\/status(?:es)?\/(\d+)/;

  function statusIdFromLink(link) {
    const href = link && typeof link.getAttribute === "function" ? link.getAttribute("href") : null;
    const match = href ? STATUS_ID.exec(href) : null;
    return match ? match[1] : null;
  }

  /* FNV-1a: a small, deterministic string hash for fingerprinting link-less tweets. */
  function hashString(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function fingerprintTweet(article) {
    const time = article.querySelector("time");
    const header = article.querySelector(SELECTORS.tweetHeader);
    const text = article.querySelector(SELECTORS.tweetText);
    const parts = [
      time ? time.getAttribute("datetime") : "",
      header ? header.textContent : "",
      text ? text.textContent : "",
    ].map((part) => (part || "").trim());

    const source = parts.some(Boolean) ? parts.join("|") : (article.textContent || "").trim();
    return source ? `fp:${hashString(source)}` : null;
  }

  /*
   * Returns the canonical status ID of the tweet in a timeline cell, or null
   * when the cell holds no tweet (spacers, loaders, modules). The primary
   * tweet's timestamp link wins over any quoted-tweet links in the same cell.
   */
  function extractTweetId(cellEl) {
    if (!cellEl || typeof cellEl.querySelector !== "function") return null;
    const isTweet = typeof cellEl.matches === "function" && cellEl.matches(SELECTORS.tweet);
    const article = isTweet ? cellEl : cellEl.querySelector(SELECTORS.tweet);
    if (!article) return null;

    const links = Array.from(article.querySelectorAll(SELECTORS.statusLink));
    const timeLink = links.find((link) => link.querySelector("time") && statusIdFromLink(link));
    if (timeLink) return statusIdFromLink(timeLink);

    const header = article.querySelector(SELECTORS.tweetHeader);
    const headerLink = header
      ? Array.from(header.querySelectorAll(SELECTORS.statusLink)).find(statusIdFromLink)
      : null;
    if (headerLink) return statusIdFromLink(headerLink);

    return fingerprintTweet(article);
  }

  /* Reads the vertical offset from a CSS transform such as translateY(12px) or translate3d(0, 12px, 0). */
  function parseTranslateY(styleText) {
    if (typeof styleText !== "string" || styleText === "") return null;
    const number = "(-?(?:\\d+\\.?\\d*|\\.\\d+))px";
    const patterns = [
      new RegExp(`translateY\\(\\s*${number}\\s*\\)`, "i"),
      new RegExp(`translate3d\\(\\s*[^,()]+,\\s*${number}`, "i"),
      new RegExp(`translate\\(\\s*[^,()]+,\\s*${number}\\s*\\)`, "i"),
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(styleText);
      if (match) {
        const value = Number(match[1]);
        return Number.isFinite(value) ? value : null;
      }
    }
    return null;
  }

  function isHomePath(pathname) {
    return State.classifyRoute(pathname, null).kind === "home";
  }

  /*
   * Finds the home timeline tabs. Matches the English labels first; on /home
   * (or when `positionalFallback` is set) falls back to tab order so other
   * languages still work: tab 0 is For You, tab 1 is Following.
   */
  function findHomeTabs(doc, options = {}) {
    const scope = doc.querySelector("main") || doc;
    const tabs = Array.from(scope.querySelectorAll(SELECTORS.tab));
    const labelOf = (tab) => (tab.textContent || "").trim();

    let forYouTab = tabs.find((tab) => /^for you$/i.test(labelOf(tab))) || null;
    let followingTab = tabs.find((tab) => /^following$/i.test(labelOf(tab))) || null;

    const location = doc.location || (doc.defaultView && doc.defaultView.location);
    const allowPositional =
      options.positionalFallback !== undefined
        ? Boolean(options.positionalFallback)
        : Boolean(location && isHomePath(location.pathname));

    if (allowPositional && tabs.length >= 2) {
      if (!forYouTab && tabs[0] !== followingTab) forYouTab = tabs[0];
      if (!followingTab && tabs[1] !== forYouTab) followingTab = tabs[1];
    }

    return { tabs, forYouTab, followingTab };
  }

  function cellTop(cell) {
    const translateY = parseTranslateY(cell.style ? cell.style.transform : null);
    if (translateY !== null) return translateY;
    return Number.isFinite(cell.offsetTop) ? cell.offsetTop : 0;
  }

  function cellHeight(cell) {
    return Number.isFinite(cell.offsetHeight) ? cell.offsetHeight : 0;
  }

  function editionMessage(limit) {
    return limit === 1
      ? "You've read the 1 post in this edition."
      : `You've read all ${limit} posts in this edition.`;
  }

  function createFeedController({ doc, win, getSettings }) {
    const rootEl = doc.documentElement;

    const allowedIds = new Set();
    const bottomById = new Map();
    let staleForYouCells = new WeakSet();
    let feedKey = null;
    let hasBlockedCells = false;
    let forYouMarks = [];
    let clamp = null;

    let redirectTarget = null;
    let redirectGuardWarned = false;

    let switchAttempts = 0;
    let lastSwitchAt = -Infinity;
    let switchGaveUp = false;
    let switchTimer = null;

    const now = () =>
      win.performance && typeof win.performance.now === "function" ? win.performance.now() : Date.now();

    function readSettings() {
      return State.normalizeSettings(typeof getSettings === "function" ? getSettings() : null);
    }

    function setSwitching(active) {
      if (active) rootEl.dataset.xnfSwitching = "true";
      else if (rootEl.dataset.xnfSwitching !== undefined) delete rootEl.dataset.xnfSwitching;
    }

    function maxAllowedBottom() {
      let max = 0;
      for (const bottom of bottomById.values()) if (bottom > max) max = bottom;
      return max;
    }

    /* ---- For You tab ---- */

    function unmarkForYou() {
      for (const el of forYouMarks) delete el.dataset.xnfForYou;
      forYouMarks = [];
    }

    function markForYou(tab) {
      const parent = tab.parentNode;
      const wrapper =
        parent && typeof parent.getAttribute === "function" && parent.getAttribute("role") === "presentation"
          ? parent
          : null;
      const targets = wrapper ? [tab, wrapper] : [tab];
      const unchanged =
        targets.length === forYouMarks.length && targets.every((el, i) => el === forYouMarks[i]);
      if (!unchanged) unmarkForYou();
      for (const el of targets) {
        if (el.dataset.xnfForYou !== "true") el.dataset.xnfForYou = "true";
      }
      forYouMarks = targets;
    }

    function clearSwitchTimer() {
      if (switchTimer !== null && typeof win.clearTimeout === "function") win.clearTimeout(switchTimer);
      switchTimer = null;
    }

    function resetSwitchState() {
      switchAttempts = 0;
      lastSwitchAt = -Infinity;
      switchGaveUp = false;
      clearSwitchTimer();
    }

    /* Re-checks after a click even if X produces no further mutations. */
    function scheduleSwitchRecheck() {
      if (typeof win.setTimeout !== "function") return;
      clearSwitchTimer();
      switchTimer = win.setTimeout(() => {
        switchTimer = null;
        sync();
      }, SWITCH_RETRY_MS);
    }

    /* Returns true while the timeline is being switched away from For You. */
    function syncHomeTabs() {
      const { forYouTab, followingTab } = findHomeTabs(doc, { positionalFallback: true });
      if (forYouTab) markForYou(forYouTab);
      else unmarkForYou();

      const forYouActive =
        Boolean(forYouTab && followingTab) && forYouTab.getAttribute("aria-selected") === "true";
      if (!forYouActive) {
        resetSwitchState();
        return false;
      }
      if (switchGaveUp) return false;

      const time = now();
      if (switchAttempts === 0 || time - lastSwitchAt >= SWITCH_RETRY_MS) {
        if (switchAttempts >= MAX_SWITCH_ATTEMPTS) {
          switchGaveUp = true;
          staleForYouCells = new WeakSet();
          clearSwitchTimer();
          console.warn(`${LOG_PREFIX} Could not switch the home timeline to Following.`);
          return false;
        }
        setSwitching(true);
        if (switchAttempts === 0) resetBudget();
        const timeline =
          doc.querySelector(SELECTORS.timeline) || doc.querySelector(SELECTORS.timelineFallback);
        const scope = timeline || doc.querySelector(SELECTORS.primaryColumn);
        if (scope) {
          for (const cell of scope.querySelectorAll(SELECTORS.cell)) staleForYouCells.add(cell);
        }
        switchAttempts += 1;
        lastSwitchAt = time;
        scheduleSwitchRecheck();
        followingTab.click();
      }
      setSwitching(true);
      return true;
    }

    /* ---- Timeline clamp & end card ---- */

    function unclamp() {
      if (!clamp) return;
      const { el, saved, applied } = clamp;
      for (const prop of Object.keys(applied)) {
        // Only restore properties X has not rewritten since our last write.
        if (el.style[prop] === applied[prop]) el.style[prop] = saved[prop] || "";
      }
      delete el.dataset.xnfClamped;
      clamp = null;
    }

    function clampWrapper(wrapper, height) {
      if (clamp && clamp.el !== wrapper) unclamp();
      if (!clamp) clamp = { el: wrapper, saved: {}, applied: {} };

      const target = { height, maxHeight: height, minHeight: "0px", overflow: "hidden" };
      for (const [prop, value] of Object.entries(target)) {
        const current = wrapper.style[prop] || "";
        if (current === value) continue;
        // Anything we did not write ourselves is X's value; keep it for unclamp().
        if (current !== clamp.applied[prop]) clamp.saved[prop] = current;
        wrapper.style[prop] = value;
      }
      clamp.applied = target;
      if (wrapper.dataset.xnfClamped !== "true") wrapper.dataset.xnfClamped = "true";
    }

    function createElement(tag, className, text) {
      const el = doc.createElement(tag);
      if (className) el.setAttribute("class", className);
      if (text) el.textContent = text;
      return el;
    }

    function buildEndCard() {
      const card = createElement("aside", "xnf-end-card");
      card.setAttribute("id", END_CARD_ID);
      card.setAttribute("role", "note");
      card.setAttribute("aria-label", "End of today's feed");

      card.appendChild(createElement("p", "xnf-end-card__kicker", "Final edition"));
      card.appendChild(createElement("h2", "xnf-end-card__title", "End of today's feed"));
      card.appendChild(createElement("p", "xnf-end-card__count", ""));

      const nav = createElement("nav", "xnf-end-card__links");
      nav.setAttribute("aria-label", "Elsewhere on X");
      for (const [label, href] of END_CARD_LINKS) {
        const link = createElement("a", "xnf-end-card__link", label);
        link.setAttribute("href", href);
        nav.appendChild(link);
      }
      card.appendChild(nav);
      return card;
    }

    function ensureEndCard(anchor, limit) {
      const parent = anchor && anchor.parentNode;
      if (!parent) return;
      const card = doc.getElementById(END_CARD_ID) || buildEndCard();

      const count = card.querySelector(".xnf-end-card__count");
      const message = editionMessage(limit);
      if (count && count.textContent !== message) count.textContent = message;

      if (card.parentNode !== parent || anchor.nextSibling !== card) {
        parent.insertBefore(card, anchor.nextSibling);
      }
    }

    function removeEndCard() {
      const card = doc.getElementById(END_CARD_ID);
      if (card) card.remove();
    }

    function setBlocked(cell, blocked) {
      if (blocked) {
        if (cell.dataset.xnfBlocked !== "true") cell.dataset.xnfBlocked = "true";
        hasBlockedCells = true;
      } else if (cell.dataset.xnfBlocked !== undefined) {
        delete cell.dataset.xnfBlocked;
      }
    }

    function unblockAll() {
      if (!hasBlockedCells) return;
      for (const cell of doc.querySelectorAll(SELECTORS.blocked)) delete cell.dataset.xnfBlocked;
      hasBlockedCells = false;
    }

    function clearFeedArtifacts() {
      unclamp();
      removeEndCard();
      unblockAll();
    }

    function resetBudget() {
      allowedIds.clear();
      bottomById.clear();
      clearFeedArtifacts();
    }

    /* Keeps the first `limit` IDs (in reading order) when the limit is lowered. */
    function trimAllowed(limit) {
      if (allowedIds.size <= limit) return;
      const kept = Array.from(allowedIds).slice(0, limit);
      allowedIds.clear();
      for (const id of kept) allowedIds.add(id);
      for (const id of Array.from(bottomById.keys())) if (!allowedIds.has(id)) bottomById.delete(id);
    }

    function enforceCap(settings) {
      const limit = settings.tweetLimit;
      trimAllowed(limit);

      const timeline =
        doc.querySelector(SELECTORS.timeline) || doc.querySelector(SELECTORS.timelineFallback);
      const scope = timeline || doc.querySelector(SELECTORS.primaryColumn);
      const allCells = scope ? Array.from(scope.querySelectorAll(SELECTORS.cell)) : [];
      const wrapper = allCells.length > 0 ? allCells[0].parentNode : null;

      // Reading order: X's virtualizer positions cells with translateY.
      const entries = allCells
        .filter((cell) => cell.parentNode === wrapper)
        .map((cell, index) => ({ cell, index, id: extractTweetId(cell), top: cellTop(cell) }))
        .sort((a, b) => a.top - b.top || a.index - b.index);

      for (const entry of entries) {
        if (staleForYouCells.has(entry.cell)) {
          entry.stale = true;
          continue;
        }
        if (entry.id === null) continue;
        entry.allowed = allowedIds.has(entry.id);
        if (!entry.allowed && allowedIds.size < limit) {
          allowedIds.add(entry.id);
          entry.allowed = true;
        }
        const height = cellHeight(entry.cell);
        if (entry.allowed && height > 0) bottomById.set(entry.id, entry.top + height);
      }

      const capReached = allowedIds.size >= limit;
      const capBottom = maxAllowedBottom();
      let lastAllowedIndex = -1;
      entries.forEach((entry, i) => {
        if (entry.allowed) lastAllowedIndex = i;
      });

      entries.forEach((entry, i) => {
        if (entry.stale) {
          setBlocked(entry.cell, true);
          return;
        }
        if (entry.id !== null) {
          setBlocked(entry.cell, !entry.allowed);
          return;
        }
        if (!capReached) {
          setBlocked(entry.cell, false);
          return;
        }
        const belowCap = capBottom > 0 ? entry.top >= capBottom - 1 : i > lastAllowedIndex;
        const alreadyBlocked = entry.cell.dataset.xnfBlocked === "true";
        const isLoader = Boolean(entry.cell.querySelector(SELECTORS.progressbar));
        setBlocked(entry.cell, isLoader || belowCap || alreadyBlocked);
      });

      if (!capReached) {
        unclamp();
        removeEndCard();
        return;
      }

      if (wrapper && capBottom > 0) clampWrapper(wrapper, `${Math.ceil(capBottom)}px`);
      else unclamp();
      ensureEndCard(timeline || wrapper, limit);
    }

    /* ---- Routing ---- */

    function getSessionStorage() {
      try {
        return win.sessionStorage || null;
      } catch (error) {
        // Access throws when site storage is blocked; the in-memory guard still applies.
        return null;
      }
    }

    function claimRedirect() {
      const store = getSessionStorage();
      if (!store) return true;
      const time = Date.now();
      let recent = [];
      try {
        const parsed = JSON.parse(store.getItem(REDIRECT_GUARD_KEY) || "[]");
        if (Array.isArray(parsed)) recent = parsed.filter((t) => typeof t === "number" && time - t < REDIRECT_WINDOW_MS);
      } catch (error) {
        recent = [];
      }
      if (recent.length >= MAX_REDIRECTS_PER_WINDOW) return false;
      recent.push(time);
      try {
        store.setItem(REDIRECT_GUARD_KEY, JSON.stringify(recent));
      } catch (error) {
        console.warn(`${LOG_PREFIX} Could not record the List redirect.`, error);
      }
      return true;
    }

    function teardown() {
      clearFeedArtifacts();
      unmarkForYou();
      setSwitching(false);
      resetSwitchState();
    }

    function sync() {
      const settings = readSettings();
      if (!settings.enabled) {
        teardown();
        feedKey = null;
        redirectTarget = null;
        return { kind: "disabled" };
      }

      let route = State.classifyRoute(win.location.pathname, settings);

      if (route.kind === "redirect-list") {
        if (redirectTarget === route.targetPath) return route;
        if (claimRedirect()) {
          teardown();
          setSwitching(true);
          redirectTarget = route.targetPath;
          win.location.replace(route.targetPath);
          return route;
        }
        if (!redirectGuardWarned) {
          redirectGuardWarned = true;
          console.warn(`${LOG_PREFIX} Skipping repeated List redirects; showing Following instead.`);
        }
        route = { kind: "home" };
      }
      redirectTarget = null;

      if (route.kind === "passthrough") {
        // The edition is kept, so opening a post and coming back does not refill the feed.
        teardown();
        return route;
      }

      const key = route.kind === "list" ? `list:${route.listId}` : "home";
      if (key !== feedKey) {
        resetBudget();
        feedKey = key;
      }

      if (route.kind === "home") {
        if (syncHomeTabs()) return { ...route, switching: true };
      } else {
        unmarkForYou();
        resetSwitchState();
      }

      setSwitching(false);
      enforceCap(settings);
      return route;
    }

    function reset() {
      teardown();
      allowedIds.clear();
      bottomById.clear();
      staleForYouCells = new WeakSet();
      feedKey = null;
      redirectTarget = null;
    }

    return {
      sync,
      reset,
      get allowedCount() {
        return allowedIds.size;
      },
    };
  }

  const api = Object.freeze({
    SELECTORS,
    END_CARD_ID,
    SWITCH_RETRY_MS,
    MAX_SWITCH_ATTEMPTS,
    extractTweetId,
    parseTranslateY,
    findHomeTabs,
    createFeedController,
  });

  root.XNewspaperFeed = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(globalThis);
