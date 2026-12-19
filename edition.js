/*
 * Saved editions: snapshots the posts of a feed, keeps them in
 * chrome.storage.local, and renders them back so reloads show the same posts
 * until the edition window ends. Posts come from a page we do not control, so
 * every stored or rendered URL goes through a sanitizer and every string is
 * written as text. Loaded as a classic script: exposes
 * `globalThis.XNewspaperEdition` in the browser and `module.exports` under Node.
 */
(function (root) {
  "use strict";

  const State =
    root.XNewspaperState || (typeof require === "function" ? require("./state.js") : undefined);

  const LOG_PREFIX = "[X Newspaper Feed]";

  /* Each feed has its own key, so tabs saving different feeds never overwrite each other. */
  const EDITION_KEY_PREFIX = "xnfEdition:";
  /* Older versions kept every feed's edition in one map under this key. */
  const EDITION_STORAGE_KEY = "xnfEditions";
  const EDITION_VIEW_ID = "xnf-edition-view";
  const EDITION_SCHEMA_VERSION = 1;
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 3600 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const MAX_MEDIA_PER_POST = 4;
  const RENDER_KEY_ATTRIBUTE = "data-xnf-render-key";
  const DEFAULT_KICKER = "Current edition";

  /* An edition dated further ahead than this was saved before the clock was set back. */
  const MAX_CLOCK_SKEW_MS = MINUTE_MS;

  const SELECTORS = Object.freeze({
    tweet: 'article[data-testid="tweet"]',
    header: '[data-testid="User-Name"]',
    text: '[data-testid="tweetText"]',
    photo: '[data-testid="tweetPhoto"]',
    video: '[data-testid="videoPlayer"], [data-testid="videoComponent"], video',
    avatar: '[data-testid="Tweet-User-Avatar"]',
    socialContext: '[data-testid="socialContext"]',
    statusLink: 'a[href*="/status/"]',
    card: '[data-testid="card.wrapper"]',
    poll: '[data-testid="cardPoll"]',
    time: "time",
    emoji: 'img[src*="/emoji/"]',
  });

  const X_ORIGIN = "(?:https?:\\/\\/(?:(?:www|mobile)\\.)?(?:x|twitter)\\.com)?";
  const PROFILE_HREF = new RegExp(`^${X_ORIGIN}\\/(\\w+)\\/?(?:[?#].*)?$`, "i");
  const STATUS_HREF = new RegExp(
    `^${X_ORIGIN}(\\/(?:i\\/web|\\w+)\\/status(?:es)?\\/\\d+)(?:[/?#].*)?$`,
    "i"
  );
  const HANDLE = /^@\w+$/;
  /* A link card's source line, such as "example.com" or "From example.com". */
  const CARD_DOMAIN = /^(?:from\s+)?((?:[^\s./:]+\.)+[^\s./:]{2,})$/i;

  /* ---- Window & time ---- */

  function windowDurationMs(windowHours) {
    const hours = Number(windowHours);
    return Number.isFinite(hours) && hours > 0 ? Math.round(hours) * HOUR_MS : 0;
  }

  /*
   * Derived from createdAt on every call instead of being stored, so changing
   * the window in the popup applies to the current edition. 0 means no window.
   */
  function getEditionExpiresAt(edition, windowHours) {
    const duration = windowDurationMs(windowHours);
    if (!edition || !Number.isFinite(edition.createdAt) || duration === 0) return 0;
    return edition.createdAt + duration;
  }

  function isEditionActive(edition, windowHours, nowMs = Date.now()) {
    if (!edition || !Number.isFinite(edition.createdAt) || !Array.isArray(edition.posts)) return false;
    return windowDurationMs(windowHours) > 0 && nowMs < getEditionExpiresAt(edition, windowHours);
  }

  /* A sealed edition has all its posts; until then the live feed is still filling it. */
  function isEditionSealed(edition, tweetLimit, windowHours, nowMs = Date.now()) {
    return isEditionActive(edition, windowHours, nowMs) && edition.posts.length >= tweetLimit;
  }

  function formatTimeRemaining(remainingMs) {
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0m";
    if (remainingMs < MINUTE_MS) return "< 1m";
    const totalMinutes = Math.floor(remainingMs / MINUTE_MS);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) return `${minutes}m`;
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }

  /* Local clock time such as "6:30 PM", or "" when the timestamp is not a real date. */
  function formatUnlockClock(expiresAtMs) {
    if (!Number.isFinite(expiresAtMs)) return "";
    const date = new Date(expiresAtMs);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  /*
   * A saved post outlives the "2m" X displayed when it was captured, so its age
   * is worked out from the real timestamp. X's own text is the fallback when
   * there is no timestamp, or when it is ahead of this computer's clock.
   */
  function formatPostAge(post, nowMs = Date.now()) {
    const postedAt = Date.parse(post.timestampIso);
    const age = nowMs - postedAt;
    if (!(age >= 0)) return post.timestampText;
    if (age < MINUTE_MS) return "now";
    if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)}m`;
    if (age < DAY_MS) return `${Math.floor(age / HOUR_MS)}h`;

    const date = new Date(postedAt);
    const isThisYear = date.getFullYear() === new Date(nowMs).getFullYear();
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      ...(isThisYear ? {} : { year: "numeric" }),
    });
  }

  /* ---- Sanitizers ---- */

  /*
   * Browsers drop tabs and newlines from URLs and read "\" as "/", so a value
   * containing either can resolve somewhere other than where it appears to.
   */
  function cleanUrl(url) {
    if (typeof url !== "string") return "";
    const trimmed = url.trim();
    return /[\u0000-\u001f\u007f\\]/.test(trimmed) ? "" : trimmed;
  }

  /* Allows same-site paths and http(s) URLs. Returns "" for everything else. */
  function sanitizeHref(url) {
    const href = cleanUrl(url);
    return /^(?:\/(?!\/)|https?:\/\/[^/?#])/i.test(href) ? href : "";
  }

  /* Allows https URLs only. Returns "" for everything else. */
  function sanitizeImageSrc(url) {
    const src = cleanUrl(url);
    return /^https:\/\/[^/?#]/i.test(src) ? src : "";
  }

  /* ---- Stored data ---- */

  function toText(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function toPostId(value) {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : toText(value);
  }

  function normalizeMedia(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => ({ src: sanitizeImageSrc(item && item.src), alt: toText(item && item.alt) }))
      .filter((item) => item.src !== "")
      .slice(0, MAX_MEDIA_PER_POST);
  }

  function normalizeQuote(raw) {
    if (!raw || typeof raw !== "object") return null;
    const quote = {
      authorName: toText(raw.authorName),
      authorHandle: toText(raw.authorHandle),
      text: toText(raw.text),
    };
    return Object.values(quote).some(Boolean) ? quote : null;
  }

  /* Returns null when the card has neither somewhere to go nor anything to say. */
  function normalizeCard(raw) {
    if (!raw || typeof raw !== "object") return null;
    const card = { url: sanitizeHref(raw.url), title: toText(raw.title), domain: toText(raw.domain) };
    return card.url || card.title ? card : null;
  }

  /* Returns a post with every field present and safe to render, or null without a usable ID. */
  function normalizePost(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = toPostId(raw.id);
    if (id === "") return null;

    const timestampIso = toText(raw.timestampIso);
    return {
      id,
      url: sanitizeHref(raw.url),
      authorName: toText(raw.authorName),
      authorHandle: toText(raw.authorHandle),
      authorUrl: sanitizeHref(raw.authorUrl),
      avatarUrl: sanitizeImageSrc(raw.avatarUrl),
      timestampText: toText(raw.timestampText),
      timestampIso: Number.isNaN(Date.parse(timestampIso)) ? "" : timestampIso,
      socialContext: toText(raw.socialContext),
      text: toText(raw.text),
      media: normalizeMedia(raw.media),
      hasVideo: raw.hasVideo === true,
      card: normalizeCard(raw.card),
      quote: normalizeQuote(raw.quote),
    };
  }

  /* Keeps the first `limit` valid posts, dropping repeated IDs. */
  function normalizePosts(raw, limit) {
    const postsById = new Map();
    for (const item of Array.isArray(raw) ? raw : []) {
      if (postsById.size >= limit) break;
      const post = normalizePost(item);
      if (post && !postsById.has(post.id)) postsById.set(post.id, post);
    }
    return Array.from(postsById.values());
  }

  function normalizeEdition(raw) {
    if (!raw || typeof raw !== "object" || raw.version !== EDITION_SCHEMA_VERSION) return null;
    const feedKey = toText(raw.feedKey);
    if (feedKey === "" || !Number.isFinite(raw.createdAt) || !Array.isArray(raw.posts)) return null;
    return {
      version: EDITION_SCHEMA_VERSION,
      feedKey,
      createdAt: raw.createdAt,
      posts: normalizePosts(raw.posts, State.MAX_TWEET_LIMIT),
    };
  }

  /* Keeps the valid editions young enough to be active under the longest window. */
  function normalizeEditionsMap(raw, nowMs = Date.now()) {
    const entries = raw && typeof raw === "object" ? Object.entries(raw) : [];
    return Object.fromEntries(
      entries
        .map(([feedKey, value]) => [feedKey, normalizeEdition(value)])
        .filter(([feedKey, edition]) => {
          if (!edition || edition.feedKey !== feedKey) return false;
          const age = nowMs - edition.createdAt;
          return age >= -MAX_CLOCK_SKEW_MS && age <= State.MAX_WINDOW_HOURS * HOUR_MS;
        })
    );
  }

  function editionStorageKey(feedKey) {
    return `${EDITION_KEY_PREFIX}${feedKey}`;
  }

  function isEditionItem(storageKey) {
    return storageKey === EDITION_STORAGE_KEY || storageKey.startsWith(EDITION_KEY_PREFIX);
  }

  /* Reads editions by feed key out of raw storage items. A feed's own key wins over the old shared map. */
  function collectEditions(items) {
    const editions = { ...items[EDITION_STORAGE_KEY] };
    for (const [storageKey, value] of Object.entries(items)) {
      if (storageKey.startsWith(EDITION_KEY_PREFIX)) {
        editions[storageKey.slice(EDITION_KEY_PREFIX.length)] = value;
      }
    }
    return editions;
  }

  /* Resolves to the saved editions by feed key; falls back to none if storage fails. */
  async function loadEditions(storageArea, nowMs = Date.now()) {
    try {
      const stored = await State.callStorage(storageArea, "get", null);
      return normalizeEditionsMap(collectEditions(stored || {}), nowMs);
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not load the saved edition.`, error);
      return {};
    }
  }

  /* Saves one feed's edition and leaves the others alone. Resolves to { ok, error? }; never rejects. */
  async function saveFeedEdition(storageArea, feedKey, edition, nowMs = Date.now()) {
    try {
      const { [feedKey]: normalized } = normalizeEditionsMap({ [feedKey]: edition }, nowMs);
      if (!normalized) throw new Error(`Not a current edition of "${feedKey}"`);
      await State.callStorage(storageArea, "set", { [editionStorageKey(feedKey)]: normalized });
      return { ok: true };
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not save the edition.`, error);
      return { ok: false, error };
    }
  }

  /* Removes one feed's edition and leaves the others alone. Resolves to { ok, error? }; never rejects. */
  async function clearFeedEdition(storageArea, feedKey) {
    try {
      await State.callStorage(storageArea, "remove", editionStorageKey(feedKey));
      return { ok: true };
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not clear the edition.`, error);
      return { ok: false, error };
    }
  }

  /*
   * Replaces every saved edition with `editionsMap`, including any another tab
   * just saved; use saveFeedEdition() or clearFeedEdition() to change one feed.
   * Resolves to { ok, error? }; never rejects.
   */
  async function saveEditions(storageArea, editionsMap, nowMs = Date.now()) {
    try {
      const items = Object.fromEntries(
        Object.entries(normalizeEditionsMap(editionsMap, nowMs)).map(([feedKey, edition]) => [
          editionStorageKey(feedKey),
          edition,
        ])
      );
      const stored = await State.callStorage(storageArea, "get", null);
      const cleared = Object.keys(stored || {}).filter((key) => isEditionItem(key) && !(key in items));
      await State.callStorage(storageArea, "set", items);
      if (cleared.length > 0) await State.callStorage(storageArea, "remove", cleared);
      return { ok: true };
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not save the edition.`, error);
      return { ok: false, error };
    }
  }

  /*
   * Applies a chrome.storage.onChanged `changes` object to `currentMap`. Returns
   * the updated map, or null when no edition changed. Removing the old shared
   * map drops nothing, because its editions have moved to their own keys by then.
   */
  function extractChangedEditions(changes, currentMap, nowMs = Date.now()) {
    const changedItems = Object.entries(changes || {})
      .filter(([storageKey]) => isEditionItem(storageKey))
      .map(([storageKey, change]) => [storageKey, change ? change.newValue : undefined]);
    if (changedItems.length === 0) return null;
    return normalizeEditionsMap({ ...currentMap, ...collectEditions(Object.fromEntries(changedItems)) }, nowMs);
  }

  /* ---- Snapshot extraction ---- */

  function collectText(node) {
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType === 1 && node.matches(SELECTORS.emoji)) return node.getAttribute("alt") || "";
    return Array.from(node.childNodes || []).map(collectText).join("");
  }

  /* X draws emoji as images, which textContent skips; read their alt text instead. */
  function readText(el) {
    if (!el) return "";
    const text = el.querySelector(SELECTORS.emoji) && el.childNodes ? collectText(el) : el.textContent;
    return toText(text);
  }

  /*
   * X wraps a quoted tweet in a clickable <div role="link">. Photos and cards
   * can be role="link" too, so the wrapper must also hold a tweet header or text.
   */
  function isQuoteCard(node) {
    return (
      node.getAttribute("role") === "link" &&
      node.tagName !== "A" &&
      Boolean(node.querySelector(`${SELECTORS.header}, ${SELECTORS.text}`))
    );
  }

  function isInsideQuoteCard(el, article) {
    for (let node = el.parentNode; node && node !== article; node = node.parentNode) {
      if (isQuoteCard(node)) return true;
    }
    return false;
  }

  /*
   * Separates a quoted tweet from the tweet quoting it. Without a recognizable
   * quote card, everything from the second author header onward is the quote,
   * because X always places the quoted tweet last.
   */
  function splitQuote(article) {
    const headers = Array.from(article.querySelectorAll(SELECTORS.header));
    const primaryHeaders = headers.filter((header) => !isInsideQuoteCard(header, article));
    const cardHeader = headers.find((header) => isInsideQuoteCard(header, article)) || null;
    const looseHeader = cardHeader ? null : primaryHeaders[1] || null;

    const { header, text, photo, avatar, statusLink, card, time } = SELECTORS;
    const inOrder = Array.from(
      article.querySelectorAll([header, text, photo, avatar, statusLink, card, time].join(", "))
    );
    const quoteStart = looseHeader ? inOrder.indexOf(looseHeader) : Infinity;

    return {
      primaryHeader: primaryHeaders[0] || null,
      quotedHeader: cardHeader || looseHeader,
      isQuoted: (el) => isInsideQuoteCard(el, article) || inOrder.indexOf(el) >= quoteStart,
    };
  }

  function matchHref(link, pattern) {
    const match = pattern.exec(sanitizeHref(link.getAttribute("href")));
    return match ? match[1] : "";
  }

  /* Quoted headers hold plain text instead of links, so the handle may come from either. */
  function readAuthor(header) {
    if (!header) return { name: "", handle: "", url: "" };
    const text = readText(header);
    const profileLinks = Array.from(header.querySelectorAll("a")).filter((link) =>
      matchHref(link, PROFILE_HREF)
    );
    const username = profileLinks.length > 0 ? matchHref(profileLinks[0], PROFILE_HREF) : "";

    let handle = username ? `@${username}` : "";
    if (!handle) {
      // A display name can look like a handle too; the real handle always comes after it.
      const labels = Array.from(header.querySelectorAll("a, div, span")).map(readText);
      const inlineHandle = /@\w+(?=\s*(?:·|$))/.exec(text);
      handle = labels.filter((label) => HANDLE.test(label)).pop() || (inlineHandle ? inlineHandle[0] : "");
    }

    const handleStart = handle ? text.lastIndexOf(handle) : -1;
    const linkedName = profileLinks.length > 0 ? readText(profileLinks[0]) : "";
    const name = handleStart >= 0 ? text.slice(0, handleStart).trim() : linkedName || text;
    return { name, handle, url: username ? `/${username}` : "" };
  }

  function matchDomain(text) {
    const match = CARD_DOMAIN.exec(text);
    return match ? match[1] : "";
  }

  /*
   * Small cards list the domain, headline and description as lines of text.
   * Large ones show the headline over a picture, and label the link
   * "example.com Headline". Polls share the card wrapper but link nowhere.
   */
  function readCard(wrapper) {
    if (!wrapper || wrapper.querySelector(SELECTORS.poll)) return null;
    const link = Array.from(wrapper.querySelectorAll("a")).find((el) => sanitizeHref(el.getAttribute("href")));

    const spans = Array.from(wrapper.querySelectorAll("span")).filter((span) => !span.matches("span span"));
    const spanLines = spans.map(readText).filter(Boolean);
    const lines = spanLines.length > 0 ? spanLines : [readText(link || wrapper)];

    const label = link ? toText(link.getAttribute("aria-label")) : "";
    const labelDomain = matchDomain(label.split(/\s/)[0]);
    const labelTitle = label.slice(labelDomain.length);

    const domain = labelDomain || lines.map(matchDomain).find(Boolean) || "";
    const headline = lines.find((line) => line !== "" && (domain === "" || matchDomain(line) !== domain));
    return { url: link ? link.getAttribute("href") : "", title: headline || labelTitle, domain };
  }

  /* Returns a plain, storable copy of the tweet in a timeline cell, or null when it holds none. */
  function extractPostSnapshot(cellEl, id) {
    if (!cellEl || typeof cellEl.querySelector !== "function") return null;
    const isTweet = typeof cellEl.matches === "function" && cellEl.matches(SELECTORS.tweet);
    const article = isTweet ? cellEl : cellEl.querySelector(SELECTORS.tweet);
    if (!article) return null;

    const { primaryHeader, quotedHeader, isQuoted } = splitQuote(article);
    const findAll = (selector) => Array.from(article.querySelectorAll(selector));
    const findPrimary = (selector) => findAll(selector).find((el) => !isQuoted(el)) || null;

    const statusLinks = findAll(SELECTORS.statusLink).filter(
      (link) => !isQuoted(link) && matchHref(link, STATUS_HREF)
    );
    const timeLink = statusLinks.find((link) => link.querySelector(SELECTORS.time));
    const statusLink = timeLink || statusLinks[0];
    const time = timeLink ? timeLink.querySelector(SELECTORS.time) : findPrimary(SELECTORS.time);

    const author = readAuthor(primaryHeader);
    const avatar = findPrimary(SELECTORS.avatar);
    const avatarImg = avatar ? avatar.querySelector("img") : null;
    const photoImgs = findAll(SELECTORS.photo)
      .filter((photo) => !isQuoted(photo))
      .flatMap((photo) => Array.from(photo.querySelectorAll("img")));

    const quotedAuthor = readAuthor(quotedHeader);
    const quotedText = findAll(SELECTORS.text).find(isQuoted);

    return normalizePost({
      id: toPostId(id),
      url: statusLink ? matchHref(statusLink, STATUS_HREF) : "",
      authorName: author.name,
      authorHandle: author.handle,
      authorUrl: author.url,
      avatarUrl: avatarImg ? avatarImg.getAttribute("src") : "",
      timestampText: readText(time),
      timestampIso: time ? time.getAttribute("datetime") : "",
      socialContext: readText(article.querySelector(SELECTORS.socialContext)),
      text: readText(findPrimary(SELECTORS.text)),
      media: photoImgs.map((img) => ({ src: img.getAttribute("src"), alt: img.getAttribute("alt") })),
      hasVideo: Boolean(article.querySelector(SELECTORS.video)),
      card: readCard(findPrimary(SELECTORS.card)),
      quote: {
        authorName: quotedAuthor.name,
        authorHandle: quotedAuthor.handle,
        text: readText(quotedText),
      },
    });
  }

  /* ---- Edition view ---- */

  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function createElement(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.setAttribute("class", className);
    if (text) el.textContent = text;
    return el;
  }

  /* Builds a link, or the plain `fallbackTag` element when there is nowhere to link to. */
  function createLink(doc, href, fallbackTag, className, text) {
    const el = createElement(doc, href ? "a" : fallbackTag, className, text);
    if (href) el.setAttribute("href", href);
    return el;
  }

  function createImage(doc, className, src, alt) {
    const img = createElement(doc, "img", className);
    img.setAttribute("loading", "lazy");
    img.setAttribute("alt", alt);
    img.setAttribute("src", src);
    return img;
  }

  function buildAvatar(doc, post) {
    if (post.avatarUrl) return createImage(doc, "xnf-post__avatar", post.avatarUrl, "");
    const label = post.authorName || post.authorHandle.replace(/^@/, "") || "X";
    const fallback = createElement(doc, "div", "xnf-post__avatar-fallback", Array.from(label)[0]);
    fallback.setAttribute("aria-hidden", "true");
    return fallback;
  }

  function buildAuthorLabels(doc, { authorName, authorHandle }) {
    const labels = [];
    if (authorName) labels.push(createElement(doc, "span", "xnf-post__author-name", authorName));
    if (authorHandle) labels.push(createElement(doc, "span", "xnf-post__author-handle", authorHandle));
    return labels;
  }

  function buildByline(doc, post) {
    const byline = createElement(doc, "div", "xnf-post__byline");
    const labels = buildAuthorLabels(doc, post);
    if (post.authorUrl && labels.length > 0) {
      const link = createLink(doc, post.authorUrl);
      link.appendChild(labels[0]);
      labels[0] = link;
    }
    for (const label of labels) byline.appendChild(label);
    return byline;
  }

  function buildTimestamp(doc, post, nowMs) {
    const wrapper = createLink(doc, post.url, "span", "xnf-post__time");
    const time = createElement(doc, "time", "", formatPostAge(post, nowMs));
    if (post.timestampIso) time.setAttribute("datetime", post.timestampIso);
    wrapper.appendChild(time);
    return wrapper;
  }

  function buildHeader(doc, post, nowMs) {
    const header = createElement(doc, "div", "xnf-post__header");
    header.appendChild(buildAvatar(doc, post));
    header.appendChild(buildByline(doc, post));
    if (post.timestampIso || post.timestampText) header.appendChild(buildTimestamp(doc, post, nowMs));
    return header;
  }

  function buildMedia(doc, media) {
    const grid = createElement(doc, "div", "xnf-post__media");
    grid.setAttribute("data-count", String(media.length));
    for (const { src, alt } of media) grid.appendChild(createImage(doc, "xnf-post__media-img", src, alt));
    return grid;
  }

  function buildCard(doc, { url, title, domain }) {
    const card = createLink(doc, url, "div", "xnf-post__card");
    const headline = title || (domain ? "" : url);
    if (domain) card.appendChild(createElement(doc, "span", "xnf-post__card-domain", domain));
    if (headline) card.appendChild(createElement(doc, "span", "xnf-post__card-title", headline));
    return card;
  }

  function buildQuote(doc, quote) {
    const card = createElement(doc, "blockquote", "xnf-post__quote");
    const labels = buildAuthorLabels(doc, quote);
    if (labels.length > 0) {
      const header = createElement(doc, "div", "xnf-post__quote-header");
      for (const label of labels) header.appendChild(label);
      card.appendChild(header);
    }
    if (quote.text) card.appendChild(createElement(doc, "p", "xnf-post__quote-text", quote.text));
    return card;
  }

  function buildPost(doc, post, nowMs) {
    const article = createElement(doc, "article", "xnf-post");
    article.setAttribute("data-xnf-post-id", post.id);

    if (post.socialContext) {
      article.appendChild(createElement(doc, "p", "xnf-post__context", post.socialContext));
    }
    article.appendChild(buildHeader(doc, post, nowMs));
    if (post.text) article.appendChild(createElement(doc, "p", "xnf-post__text", post.text));
    if (post.media.length > 0) article.appendChild(buildMedia(doc, post.media));
    if (post.hasVideo) {
      article.appendChild(
        createLink(doc, post.url, "span", "xnf-post__video-badge", "Video attached — view on X")
      );
    }
    if (post.card) article.appendChild(buildCard(doc, post.card));
    if (post.quote) article.appendChild(buildQuote(doc, post.quote));
    if (post.url) {
      const footer = createElement(doc, "div", "xnf-post__footer");
      footer.appendChild(createLink(doc, post.url, "span", "xnf-post__open", "Open post on X"));
      article.appendChild(footer);
    }
    return article;
  }

  function buildView(doc) {
    const view = createElement(doc, "section", "xnf-edition-view");
    view.setAttribute("id", EDITION_VIEW_ID);
    view.setAttribute("aria-label", "Current X Newspaper edition");

    const banner = createElement(doc, "header", "xnf-edition-banner");
    banner.appendChild(createElement(doc, "p", "xnf-edition-banner__kicker"));
    banner.appendChild(createElement(doc, "p", "xnf-edition-banner__meta"));
    view.appendChild(banner);
    view.appendChild(createElement(doc, "div", "xnf-post-list"));
    return view;
  }

  function bannerMessage(count, expiresAt, nowMs) {
    const showing = `Showing the same ${count} ${count === 1 ? "post" : "posts"}`;
    if (expiresAt <= nowMs) return showing;
    const clock = formatUnlockClock(expiresAt);
    const remaining = formatTimeRemaining(expiresAt - nowMs);
    return `${showing} · Next edition in ${remaining}${clock ? ` (at ${clock})` : ""}`;
  }

  /* Changes when a different post is shown, or when a newer snapshot of one has more in it. */
  function renderKey(posts) {
    return posts
      .map((post) =>
        [
          post.id,
          post.text.length,
          post.media.length,
          Number(post.avatarUrl !== ""),
          Number(post.timestampIso !== ""),
          Number(post.hasVideo),
          post.card ? Object.values(post.card).join("").length : "-",
          post.quote ? post.quote.text.length : "-",
        ].join(":")
      )
      .join("|");
  }

  function refreshPostAges(view, posts, nowMs) {
    const postsById = new Map(posts.map((post) => [post.id, post]));
    for (const article of view.querySelectorAll(".xnf-post")) {
      const post = postsById.get(article.getAttribute("data-xnf-post-id"));
      const time = article.querySelector(SELECTORS.time);
      if (post && time) setText(time, formatPostAge(post, nowMs));
    }
  }

  /*
   * Returns the edition view, reusing the one already in the document. Runs on
   * every sync, so it only touches the DOM when the posts, their ages or the
   * banner changed; otherwise its own writes would retrigger content.js's
   * mutation observer. `kicker` and `metaText` replace the banner's two lines.
   * The caller attaches the returned element to the page.
   */
  function renderEditionView(
    doc,
    { edition, limit, windowHours, nowMs = Date.now(), kicker = DEFAULT_KICKER, metaText }
  ) {
    const posts = normalizePosts(edition && edition.posts, State.clampTweetLimit(limit));
    const view = doc.getElementById(EDITION_VIEW_ID) || buildView(doc);

    const meta =
      metaText === undefined
        ? bannerMessage(posts.length, getEditionExpiresAt(edition, windowHours), nowMs)
        : metaText;
    setText(view.querySelector(".xnf-edition-banner__kicker"), kicker);
    setText(view.querySelector(".xnf-edition-banner__meta"), meta);

    const key = renderKey(posts);
    if (view.getAttribute(RENDER_KEY_ATTRIBUTE) === key) {
      refreshPostAges(view, posts, nowMs);
      return view;
    }
    const list = view.querySelector(".xnf-post-list");
    list.textContent = "";
    for (const post of posts) list.appendChild(buildPost(doc, post, nowMs));
    view.setAttribute(RENDER_KEY_ATTRIBUTE, key);
    return view;
  }

  const api = Object.freeze({
    EDITION_KEY_PREFIX,
    EDITION_STORAGE_KEY,
    EDITION_VIEW_ID,
    EDITION_SCHEMA_VERSION,
    HOUR_MS,
    windowDurationMs,
    getEditionExpiresAt,
    isEditionActive,
    isEditionSealed,
    formatTimeRemaining,
    formatUnlockClock,
    formatPostAge,
    sanitizeHref,
    sanitizeImageSrc,
    extractPostSnapshot,
    normalizePost,
    normalizeEdition,
    normalizeEditionsMap,
    editionStorageKey,
    loadEditions,
    saveFeedEdition,
    clearFeedEdition,
    saveEditions,
    extractChangedEditions,
    renderEditionView,
  });

  root.XNewspaperEdition = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(globalThis);
