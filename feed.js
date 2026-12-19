/*
 * Feed logic for the content script: locks the home timeline to Following,
 * caps the timeline at a fixed number of posts, saves those posts as an
 * edition that is shown again until its window ends, and renders the end card.
 * Every function takes its DOM (`doc`, `win`) as an argument so it can run
 * against lightweight mock DOMs under Node. Loaded as a classic script:
 * exposes `globalThis.XNewspaperFeed` in the browser and `module.exports` under Node.
 */
(function (root) {
  "use strict";

  const State =
    root.XNewspaperState || (typeof require === "function" ? require("./state.js") : undefined);
  const Edition =
    root.XNewspaperEdition || (typeof require === "function" ? require("./edition.js") : undefined);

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
    replayHidden: "[data-xnf-replay-hidden]",
  });

  const END_CARD_ID = "xnf-end-card";
  const END_CARD_LINKS = Object.freeze([
    ["Search", "/search"],
    ["Messages", "/messages"],
    ["Bookmarks", "/i/bookmarks"],
  ]);
  const NEW_EDITION_MESSAGE = "A new edition is ready.";
  const PRIOR_POSTS_MESSAGE = "Saved earlier in this edition";

  const HOME_FEED = "home";
  /* Marks cells X mounted under the For You tab. Never a feed with an edition of its own. */
  const FOR_YOU_FEED = "for-you";

  /* The For You -> Following click is retried at most this often, this many times. */
  const SWITCH_RETRY_MS = 800;
  const MAX_SWITCH_ATTEMPTS = 3;

  /* Stops a reload loop if X ever bounces the List page back to /home. */
  const REDIRECT_GUARD_KEY = "xnf:list-redirects";
  const REDIRECT_WINDOW_MS = 10000;
  const MAX_REDIRECTS_PER_WINDOW = 3;

  const STATUS_ID = /\/status(?:es)?\/(\d+)/;
  const LIST_HREF = /\/i\/lists\/(\d+)/;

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

  const labelOf = (tab) => (tab.textContent || "").trim();

  /*
   * Finds the home timeline tabs. Matches the English labels first; on /home
   * (or when `positionalFallback` is set) falls back to tab order so other
   * languages still work: tab 0 is For You, tab 1 is Following.
   */
  function findHomeTabs(doc, options = {}) {
    const scope = doc.querySelector("main") || doc;
    const tabs = Array.from(scope.querySelectorAll(SELECTORS.tab));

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

  /*
   * Lists pinned to the home page open as extra tabs on /home, and each one is a
   * feed of its own. A tab that does not link to its List is told apart by its label.
   */
  function homeFeedKey({ tabs, forYouTab, followingTab }) {
    const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
    if (!selected || selected === forYouTab || selected === followingTab) return HOME_FEED;

    const listMatch = [selected, ...selected.querySelectorAll("a")]
      .map((link) => LIST_HREF.exec(link.getAttribute("href") || ""))
      .find(Boolean);
    if (listMatch) return `list:${listMatch[1]}`;
    return `${HOME_FEED}:tab:${labelOf(selected).toLowerCase().replace(/\s+/g, "-")}`;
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

  function priorPostsMessage(moreCount) {
    return moreCount > 0 ? `${PRIOR_POSTS_MESSAGE} · ${moreCount} more below` : PRIOR_POSTS_MESSAGE;
  }

  const sizeOf = (value) => (value ? value.length : 0);
  /* Total text in a quote or link card, as a measure of how completely X had filled it in. */
  const detailSize = (details) => (details ? Object.values(details).join("").length : 0);

  /*
   * X fills posts in gradually: avatars, images and link cards load late, and
   * "Show more" expands the text. Adds what `latest` has beyond `saved`, and
   * returns `saved` itself when that is nothing, so callers can detect a change
   * by identity.
   */
  function upgradePost(saved, latest) {
    const gained = Object.keys(latest).filter((key) => {
      if (key === "text" || key === "media") return sizeOf(latest[key]) > sizeOf(saved[key]);
      if (key === "quote" || key === "card") return detailSize(latest[key]) > detailSize(saved[key]);
      return !saved[key] && Boolean(latest[key]);
    });
    if (gained.length === 0) return saved;
    return { ...saved, ...Object.fromEntries(gained.map((key) => [key, latest[key]])) };
  }

  /* Appends new posts and upgrades known ones. Returns `posts` itself when `additions` change nothing. */
  function mergePosts(posts, additions) {
    const byId = new Map(posts.map((post) => [post.id, post]));
    let changed = false;
    for (const post of additions) {
      const known = byId.get(post.id);
      const merged = known ? upgradePost(known, post) : post;
      if (merged === known) continue;
      byId.set(post.id, merged);
      changed = true;
    }
    return changed ? Array.from(byId.values()) : posts;
  }

  function createFeedController({ doc, win, getSettings, getEditions, saveEdition, clearEdition, nowMs }) {
    const rootEl = doc.documentElement;

    // Without persistence callbacks, editions last as long as the controller.
    const memory = {};
    const readEditions = typeof getEditions === "function" ? getEditions : () => memory;
    const storeEdition =
      typeof saveEdition === "function"
        ? saveEdition
        : (key, edition) => {
            memory[key] = edition;
          };
    const dropEdition =
      typeof clearEdition === "function"
        ? clearEdition
        : (key) => {
            delete memory[key];
          };

    const allowedIds = new Set();
    const bottomById = new Map();
    /* Every post X's timeline has mounted for the current feed since the page loaded. */
    const timelineIds = new Set();
    /* The feed each cell was mounted for; X can switch tabs before it swaps the cells. */
    let cellFeeds = new WeakMap();
    let feedKey = null;
    let hasBlockedCells = false;
    let forYouMarks = [];
    let clamp = null;

    /*
     * The edition on screen: { edition, live, seeded, partial, savedPosts }, or null
     * before the first post. `live` means X's own timeline is still showing it,
     * `seeded` is how many posts it already had when that live session began,
     * `partial` means those posts are shown as saved copies above X's timeline, and
     * `savedPosts` is the last posts array offered to storage.
     */
    let shown = null;

    let redirectTarget = null;
    let redirectGuardWarned = false;

    let switchAttempts = 0;
    let lastSwitchAt = -Infinity;
    let switchGaveUp = false;
    let switchTimer = null;

    const now = () =>
      win.performance && typeof win.performance.now === "function" ? win.performance.now() : Date.now();
    // Edition timestamps outlive the page, so they need the wall clock rather than performance.now().
    const wallNow = () => (typeof nowMs === "function" ? nowMs() : Date.now());

    function readSettings() {
      return State.normalizeSettings(typeof getSettings === "function" ? getSettings() : null);
    }

    function readStoredEdition() {
      const editions = readEditions();
      return (editions && editions[feedKey]) || null;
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

    function findTimeline() {
      const timeline =
        doc.querySelector(SELECTORS.timeline) || doc.querySelector(SELECTORS.timelineFallback);
      const scope = timeline || doc.querySelector(SELECTORS.primaryColumn);
      const cells = scope ? Array.from(scope.querySelectorAll(SELECTORS.cell)) : [];
      const wrapper = cells.length > 0 ? cells[0].parentNode : null;
      return { anchor: timeline || wrapper, wrapper, cells };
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

    function rememberForYouCells() {
      for (const cell of findTimeline().cells) cellFeeds.set(cell, FOR_YOU_FEED);
    }

    function rememberFeedCells() {
      for (const cell of findTimeline().cells) {
        if (!cellFeeds.has(cell)) cellFeeds.set(cell, feedKey);
      }
    }

    /* Returns true while the timeline is being switched away from For You. */
    function syncHomeTabs({ forYouTab, followingTab }) {
      if (forYouTab) markForYou(forYouTab);
      else unmarkForYou();

      const forYouActive =
        Boolean(forYouTab && followingTab) && forYouTab.getAttribute("aria-selected") === "true";
      if (!forYouActive) {
        // While the switch was stuck, the budget went to For You posts.
        if (switchGaveUp) resetBudget();
        resetSwitchState();
        return false;
      }
      rememberForYouCells();
      if (switchGaveUp) return false;

      const time = now();
      if (switchAttempts === 0 || time - lastSwitchAt >= SWITCH_RETRY_MS) {
        if (switchAttempts >= MAX_SWITCH_ATTEMPTS) {
          switchGaveUp = true;
          clearSwitchTimer();
          console.warn(`${LOG_PREFIX} Could not switch the home timeline to Following.`);
          return false;
        }
        setSwitching(true);
        if (switchAttempts === 0) resetBudget();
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
      card.appendChild(createElement("p", "xnf-end-card__window", ""));

      const refresh = createElement("button", "xnf-end-card__refresh", "Load new edition");
      refresh.setAttribute("type", "button");
      refresh.addEventListener("click", loadNewEdition);
      card.appendChild(refresh);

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

    function setText(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }

    function setHidden(el, hidden) {
      if (el.hidden === hidden) return;
      el.hidden = hidden;
      if (hidden) el.setAttribute("hidden", "");
      else el.removeAttribute("hidden");
    }

    function placeAfter(anchor, el) {
      if (el.parentNode === anchor.parentNode && anchor.nextSibling === el) return;
      anchor.parentNode.insertBefore(el, anchor.nextSibling);
    }

    function placeBefore(anchor, el) {
      if (el.nextSibling === anchor) return;
      anchor.parentNode.insertBefore(el, anchor);
    }

    /* `notice` is the edition window's { text, expired }, or null when there is no window. */
    function ensureEndCard(anchor, limit, notice) {
      if (!anchor || !anchor.parentNode) return;
      const card = doc.getElementById(END_CARD_ID) || buildEndCard();

      setText(card.querySelector(".xnf-end-card__count"), editionMessage(limit));
      const windowLine = card.querySelector(".xnf-end-card__window");
      setText(windowLine, notice ? notice.text : "");
      setHidden(windowLine, !notice);
      setHidden(card.querySelector(".xnf-end-card__refresh"), !(notice && notice.expired));

      placeAfter(anchor, card);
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

    function removeEditionView() {
      const view = doc.getElementById(Edition.EDITION_VIEW_ID);
      if (view) view.remove();
    }

    function revealTimeline() {
      for (const el of doc.querySelectorAll(SELECTORS.replayHidden)) delete el.dataset.xnfReplayHidden;
    }

    function clearFeedArtifacts() {
      removeEditionView();
      revealTimeline();
      unclamp();
      removeEndCard();
      unblockAll();
    }

    function clearBudget() {
      allowedIds.clear();
      bottomById.clear();
    }

    function resetBudget() {
      clearBudget();
      timelineIds.clear();
      shown = null;
      clearFeedArtifacts();
    }

    /* Keeps the first `limit` IDs in reading order, so lowering the limit drops the last posts. */
    function setAllowed(ids, limit) {
      allowedIds.clear();
      for (const id of ids.slice(0, limit)) allowedIds.add(id);
      for (const id of Array.from(bottomById.keys())) if (!allowedIds.has(id)) bottomById.delete(id);
    }

    /* The mounted cells in reading order: X's virtualizer positions them with translateY. */
    function readTimeline() {
      const { anchor, wrapper, cells } = findTimeline();
      const entries = cells
        .filter((cell) => cell.parentNode === wrapper)
        .map((cell, index) => ({
          cell,
          index,
          id: extractTweetId(cell),
          top: cellTop(cell),
          // If the switch to Following never worked, For You is all there is to show.
          stale: !switchGaveUp && cellFeeds.get(cell) !== feedKey,
        }))
        .sort((a, b) => a.top - b.top || a.index - b.index);
      return { anchor, wrapper, entries };
    }

    const mountedPosts = (entries) => entries.filter((entry) => entry.id !== null && !entry.stale);

    /*
     * Spends the remaining budget on the mounted posts. `priorIds` are the posts
     * already shown as saved copies above the timeline: they stay part of the
     * budget, but their live cells are hidden and take up no room.
     */
    function admitPosts(entries, limit, priorIds) {
      for (const entry of mountedPosts(entries)) {
        entry.prior = priorIds.has(entry.id);
        if (entry.prior) continue;
        if (allowedIds.size < limit) allowedIds.add(entry.id);
        entry.allowed = allowedIds.has(entry.id);
        if (!entry.allowed) continue;

        // A hidden cell has no height to measure.
        setBlocked(entry.cell, false);
        const height = cellHeight(entry.cell);
        if (height > 0) bottomById.set(entry.id, entry.top + height);
      }
    }

    /* Hides everything past the budget and, once it is spent, ends the timeline with the end card. */
    function renderCap({ anchor, wrapper, entries }, limit, notice) {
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
      ensureEndCard(anchor, limit, notice);
    }

    /* ---- Editions ---- */

    function windowNotice(edition, windowHours, time) {
      if (!Edition.isEditionActive(edition, windowHours, time)) {
        return { text: NEW_EDITION_MESSAGE, expired: true };
      }
      const expiresAt = Edition.getEditionExpiresAt(edition, windowHours);
      const remaining = Edition.formatTimeRemaining(expiresAt - time);
      const clock = Edition.formatUnlockClock(expiresAt);
      return { text: `Next edition in ${remaining}${clock ? ` (at ${clock})` : ""}`, expired: false };
    }

    /* Adopts the stored edition. Posts this tab captured but has not stored yet are kept. */
    function followStored(stored) {
      if (!shown || shown.edition.createdAt !== stored.createdAt) {
        shown = { edition: stored, live: false, seeded: 0, partial: false, savedPosts: null };
        clearBudget();
      } else if (shown.live) {
        shown.edition = { ...shown.edition, posts: mergePosts(shown.edition.posts, stored.posts) };
      } else {
        shown.edition = stored;
      }
    }

    function setLive(live) {
      shown.live = live;
      shown.seeded = shown.edition.posts.length;
      shown.partial = false;
      clearBudget();
    }

    function capturePosts(entries, time) {
      const snapshots = entries
        .filter((entry) => entry.allowed || entry.prior)
        .map((entry) => Edition.extractPostSnapshot(entry.cell, entry.id))
        .filter(Boolean);
      if (snapshots.length === 0) return;

      if (!shown) {
        const edition = { version: Edition.EDITION_SCHEMA_VERSION, feedKey, createdAt: time, posts: [] };
        shown = { edition, live: true, seeded: 0, partial: false, savedPosts: null };
      }
      shown.edition = { ...shown.edition, posts: mergePosts(shown.edition.posts, snapshots) };
    }

    /* Stores whatever storage is missing. Posts another tab saved to the same edition keep their place. */
    function storeCaptured() {
      const { edition } = shown;
      if (shown.savedPosts === edition.posts) return;
      shown.savedPosts = edition.posts;

      const stored = readStoredEdition();
      const storedPosts = stored && stored.createdAt === edition.createdAt ? stored.posts : [];
      const posts = mergePosts(storedPosts, edition.posts);
      if (posts !== storedPosts) storeEdition(feedKey, { ...edition, posts });
    }

    function showReplay(limit, windowHours, time) {
      unclamp();
      unblockAll();
      const { anchor } = findTimeline();
      if (!anchor) return;

      for (const el of doc.querySelectorAll(SELECTORS.replayHidden)) {
        if (el !== anchor) delete el.dataset.xnfReplayHidden;
      }
      if (anchor.dataset.xnfReplayHidden !== "true") anchor.dataset.xnfReplayHidden = "true";

      const { edition } = shown;
      const view = Edition.renderEditionView(doc, { edition, limit, windowHours, nowMs: time });
      if (view.dataset.xnfPartial !== undefined) delete view.dataset.xnfPartial;
      placeAfter(anchor, view);
      const count = Math.min(limit, edition.posts.length);
      ensureEndCard(view, count, windowNotice(edition, windowHours, time));
    }

    /*
     * Decides whether the posts saved on an earlier visit need saved copies,
     * because X's timeline has moved on without them. A post that is not mounted
     * may only be out of view: X mounts posts as the reader gets to them and
     * unmounts those left behind. So X's timeline keeps them while it retraces the
     * saved posts in order, and once it has mounted them all, unless newer posts
     * take over its top.
     *
     * Copies on screen stay until X's timeline leads with the saved posts itself.
     * Hiding live cells makes X mount more of them, so going back any sooner could
     * flip between the two layouts forever.
     */
    function needsPriorPosts(priorPosts, entries) {
      if (priorPosts.length === 0) return false;

      const seenIds = Array.from(timelineIds);
      const hasSeenAll = priorPosts.every(({ id }) => timelineIds.has(id));
      const isRetracing =
        seenIds.length > 0 &&
        seenIds.length < priorPosts.length &&
        seenIds.every((id, i) => id === priorPosts[i].id);
      if (!hasSeenAll && !isRetracing) return true;

      const mountedIds = mountedPosts(entries).map(({ id }) => id);
      const isTopMounted = mountedIds.length > 0 && entries[0].top <= 0;
      const isPriorOnTop = isTopMounted && priorPosts.some(({ id }) => id === mountedIds[0]);
      if (shown.partial) return !isPriorOnTop;
      return isTopMounted && !isPriorOnTop && !priorPosts.every(({ id }) => mountedIds.includes(id));
    }

    /* Shows the posts an earlier visit saved above X's timeline, which carries on from there. */
    function showPriorPosts(anchor, priorCount, limit, windowHours, time) {
      if (!anchor) return;
      const view = Edition.renderEditionView(doc, {
        edition: shown.edition,
        limit: priorCount,
        windowHours,
        nowMs: time,
        metaText: priorPostsMessage(limit - priorCount),
      });
      if (view.dataset.xnfPartial !== "true") view.dataset.xnfPartial = "true";
      placeBefore(anchor, view);
    }

    function showLive(limit, windowHours, time) {
      revealTimeline();
      const posts = shown ? shown.edition.posts : [];
      setAllowed(posts.map((post) => post.id), limit);

      const feed = readTimeline();
      const mounted = mountedPosts(feed.entries);
      for (const { id } of mounted) timelineIds.add(id);

      const priorPosts = shown ? posts.slice(0, Math.min(shown.seeded, limit)) : [];
      const isPartial = needsPriorPosts(priorPosts, feed.entries);
      if (shown && shown.partial !== isPartial) {
        shown.partial = isPartial;
        // Posts sit elsewhere in the other layout, so the positions measured so far no longer apply.
        bottomById.clear();
      }

      admitPosts(feed.entries, limit, new Set(isPartial ? priorPosts.map((post) => post.id) : []));
      capturePosts(feed.entries, time);
      if (shown && Edition.isEditionActive(shown.edition, windowHours, time)) storeCaptured();

      // X can replace its timeline in place, leaving a full edition with nothing on screen.
      const isReplaced = mounted.length > 0 && !mounted.some((entry) => entry.allowed);
      if (isReplaced && shown && Edition.isEditionSealed(shown.edition, limit, windowHours, time)) {
        setLive(false);
        showReplay(limit, windowHours, time);
        return;
      }

      if (isPartial) showPriorPosts(feed.anchor, priorPosts.length, limit, windowHours, time);
      else removeEditionView();
      renderCap(feed, limit, shown ? windowNotice(shown.edition, windowHours, time) : null);
    }

    /* Caps X's timeline for this visit only, without saving anything. */
    function syncVisit(limit) {
      shown = null;
      removeEditionView();
      revealTimeline();
      setAllowed(Array.from(allowedIds), limit);
      const feed = readTimeline();
      admitPosts(feed.entries, limit, new Set());
      renderCap(feed, limit, null);
    }

    /*
     * Shows the feed's edition: a full one is replayed from storage, an unfilled
     * one keeps capturing from X's timeline. Expiry is worked out on every sync
     * and never written back, so a window or limit that is only passing through
     * a smaller number while the reader types it costs nothing.
     */
    function syncEdition(limit, windowHours) {
      const time = wallNow();
      const isActive = (edition) => Edition.isEditionActive(edition, windowHours, time);
      const isSealed = (edition) => Edition.isEditionSealed(edition, limit, windowHours, time);

      // For You posts must never fill the Following edition, so a stuck switch can only replay a full one.
      const stored = readStoredEdition();
      const isUsable = switchGaveUp ? isSealed : isActive;
      // An edition that expires on screen stays there until the reader asks for the next one.
      if (isUsable(stored) && (!shown || isActive(shown.edition))) followStored(stored);

      const unfilled = !shown || (isActive(shown.edition) && !isSealed(shown.edition));
      if (switchGaveUp && unfilled) {
        syncVisit(limit);
        return;
      }

      if (shown && isActive(shown.edition)) {
        // A live session lasts until the reader leaves, so a full edition does not replace the
        // timeline mid-scroll. If the saved posts alone cover the limit, it has nothing to capture.
        const live = unfilled || (shown.live && limit > shown.seeded);
        if (live !== shown.live) setLive(live);
      }

      if (shown && !shown.live) showReplay(limit, windowHours, time);
      else showLive(limit, windowHours, time);
    }

    function loadNewEdition() {
      const { editionWindowHours } = readSettings();
      // Another tab may already have started the next edition; only an expired one is dropped.
      if (!Edition.isEditionActive(readStoredEdition(), editionWindowHours, wallNow())) dropEdition(feedKey);

      if (win.location && typeof win.location.reload === "function") {
        // The expired edition stays up until the page goes away. Resetting first would
        // uncover the old timeline and could capture its posts as the new edition.
        win.location.reload();
        return;
      }
      reset();
      sync();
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
      shown = null;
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

      // The composer opens over the current page, so everything underneath stays as it is.
      if (route.kind === "overlay") return route;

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
        // The budget is kept, so opening a post and coming back does not refill the feed.
        teardown();
        return route;
      }

      const homeTabs = route.kind === "home" ? findHomeTabs(doc, { positionalFallback: true }) : null;
      const key = homeTabs ? homeFeedKey(homeTabs) : `list:${route.listId}`;
      if (key !== feedKey) {
        resetBudget();
        feedKey = key;
      }

      if (homeTabs) {
        if (syncHomeTabs(homeTabs)) return { ...route, switching: true };
      } else {
        unmarkForYou();
        resetSwitchState();
      }

      setSwitching(false);
      rememberFeedCells();
      if (settings.editionWindowHours > 0) syncEdition(settings.tweetLimit, settings.editionWindowHours);
      else syncVisit(settings.tweetLimit);
      return route;
    }

    function reset() {
      teardown();
      clearBudget();
      timelineIds.clear();
      cellFeeds = new WeakMap();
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
