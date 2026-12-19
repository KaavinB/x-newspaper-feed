import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readText = (relativePath) => readFileSync(join(ROOT, relativePath), "utf8");

const State = require("../state.js");
const Edition = require("../edition.js");
const Feed = require("../feed.js");
const { initContent } = require("../content.js");
const { initPopup } = require("../popup.js");

const NOW = Date.UTC(2026, 11, 16, 8);
const { HOUR_MS } = Edition;
const MINUTE_MS = 60 * 1000;

/*
 * In-memory chrome.storage double that mimics Chrome's callback API:
 * callbacks run asynchronously, values are copied in and out, get(null) returns
 * every item, failures are reported via runtime.lastError, and set() and
 * remove() notify onChanged listeners with { key: { oldValue, newValue } }.
 * `data` backs storage.sync, `localData` storage.local.
 */
function createFakeChrome(initial = {}, { getError, setError } = {}) {
  const data = { ...initial };
  const localData = {};
  const listeners = new Set();
  const heldGets = [];
  let holdGets = false;

  const createArea = (areaName, items) => {
    const readItems = (query) => {
      if (query === null) return items;
      return Object.fromEntries(Object.entries(query).map(([key, fallback]) => [key, key in items ? items[key] : fallback]));
    };
    const write = (applyChanges, callback) =>
      queueMicrotask(() => {
        if (setError) {
          chromeApi.runtime.lastError = { message: setError };
          callback();
          chromeApi.runtime.lastError = undefined;
          return;
        }
        const changes = applyChanges();
        callback();
        chromeApi.emitChange(changes, areaName);
      });

    return {
      get(query, callback) {
        const respond = () => {
          if (getError) chromeApi.runtime.lastError = { message: getError };
          callback(getError ? undefined : structuredClone(readItems(query)));
          chromeApi.runtime.lastError = undefined;
        };
        if (holdGets) heldGets.push(respond);
        else queueMicrotask(respond);
      },
      set(values, callback) {
        const saved = structuredClone(values);
        write(() => {
          const changes = {};
          for (const [key, newValue] of Object.entries(saved)) {
            changes[key] = { oldValue: items[key], newValue };
            items[key] = newValue;
          }
          return changes;
        }, callback);
      },
      remove(keys, callback) {
        write(() => {
          const changes = {};
          for (const key of [keys].flat().filter((name) => name in items)) {
            changes[key] = { oldValue: items[key] };
            delete items[key];
          }
          return changes;
        }, callback);
      },
    };
  };

  const chromeApi = {
    runtime: { lastError: undefined },
    storage: {
      sync: createArea("sync", data),
      local: createArea("local", localData),
      onChanged: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    },
    data,
    localData,
    listenerCount: () => listeners.size,
    emitChange(changes, areaName) {
      for (const listener of listeners) listener(changes, areaName);
    },
    holdGets() {
      holdGets = true;
    },
    releaseGets() {
      holdGets = false;
      heldGets.splice(0).forEach((respond) => respond());
    },
  };
  return chromeApi;
}

/* Lets queued storage callbacks and change events run. */
const flushStorage = () => new Promise((resolve) => setImmediate(resolve));

/*
 * Minimal DOM double. Supports the selector subset the extension uses:
 * tag, #id, .class, [attr], [attr="v"], [attr^="v"], [attr*="v"], descendant
 * combinators and comma lists. Anything else throws, so production code
 * cannot silently depend on unsupported selectors.
 */
const SELECTOR_TOKEN = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[\s*([\w-]+)\s*(?:([\^*]?=)\s*"([^"]*)"\s*)?\]/y;

function splitTopLevel(text, isSeparator) {
  const parts = [];
  let current = "";
  let depth = 0;
  let quote = null;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') quote = ch;
    if (ch === "[") depth += 1;
    if (ch === "]") depth -= 1;
    if (depth === 0 && !quote && isSeparator(ch)) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function parseCompound(text) {
  const compound = { tag: null, id: null, classes: [], attrs: [] };
  let position = 0;
  while (position < text.length) {
    SELECTOR_TOKEN.lastIndex = position;
    const match = SELECTOR_TOKEN.exec(text);
    if (!match) throw new Error(`Mock DOM cannot parse selector "${text}"`);
    const [, tag, id, className, attrName, operator, attrValue] = match;
    if (tag) compound.tag = tag.toUpperCase();
    if (id) compound.id = id;
    if (className) compound.classes.push(className);
    if (attrName) compound.attrs.push({ name: attrName, operator, value: attrValue });
    position = SELECTOR_TOKEN.lastIndex;
  }
  return compound;
}

function parseSelector(selector) {
  return splitTopLevel(selector, (ch) => ch === ",").map((part) =>
    splitTopLevel(part, (ch) => /\s/.test(ch)).map(parseCompound)
  );
}

function matchesCompound(el, compound) {
  if (!(el instanceof FakeElement)) return false;
  if (compound.tag && el.tagName !== compound.tag) return false;
  if (compound.id && el.getAttribute("id") !== compound.id) return false;
  const classes = (el.getAttribute("class") || "").split(/\s+/);
  if (!compound.classes.every((name) => classes.includes(name))) return false;
  return compound.attrs.every(({ name, operator, value }) => {
    const actual = el.getAttribute(name);
    if (actual === null) return false;
    if (operator === "=") return actual === value;
    if (operator === "^=") return actual.startsWith(value);
    if (operator === "*=") return actual.includes(value);
    return true;
  });
}

function matchesChain(el, chain) {
  if (!matchesCompound(el, chain[chain.length - 1])) return false;
  let node = el.parentNode;
  for (let i = chain.length - 2; i >= 0; i -= 1) {
    while (node && !matchesCompound(node, chain[i])) node = node.parentNode;
    if (!node) return false;
    node = node.parentNode;
  }
  return true;
}

const toDataAttribute = (key) => `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;

function createDataset(el) {
  return new Proxy(
    {},
    {
      get: (_, key) => (typeof key === "string" ? el.getAttribute(toDataAttribute(key)) ?? undefined : undefined),
      set: (_, key, value) => {
        el.setAttribute(toDataAttribute(key), value);
        return true;
      },
      deleteProperty: (_, key) => {
        el.removeAttribute(toDataAttribute(key));
        return true;
      },
      has: (_, key) => el.hasAttribute(toDataAttribute(key)),
    }
  );
}

class FakeText {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentNode = null;
  }

  get textContent() {
    return this.nodeValue;
  }
}

/* Counts every attribute and child-list write, so tests can prove that a repeated render is a no-op. */
let domWrites = 0;

class FakeElement {
  constructor(tagName) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.style = {};
    this.offsetTop = 0;
    this.layoutHeight = 0;
    this.clickCount = 0;
    this.onClick = null;
    this.clickListeners = [];
    this.dataset = createDataset(this);
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  /* 0 inside anything styles.css hides, as in a browser. */
  get offsetHeight() {
    for (let node = this; node; node = node.parentNode) {
      if (node.dataset.xnfBlocked === "true" || node.dataset.xnfReplayHidden === "true") return 0;
    }
    return this.layoutHeight;
  }

  set offsetHeight(value) {
    this.layoutHeight = value;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    domWrites += 1;
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    domWrites += 1;
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }

  set textContent(value) {
    domWrites += 1;
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes = [];
    if (value !== "") this.appendText(value);
  }

  appendText(value) {
    const text = new FakeText(String(value));
    text.parentNode = this;
    this.childNodes.push(text);
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  appendChild(child) {
    domWrites += 1;
    child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    domWrites += 1;
    child.remove();
    const index = this.childNodes.indexOf(reference);
    if (index < 0) throw new Error("insertBefore: reference is not a child");
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    domWrites += 1;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }

  addEventListener(type, listener) {
    if (type !== "click") throw new Error(`Mock DOM does not dispatch "${type}" events`);
    this.clickListeners.push(listener);
  }

  matches(selector) {
    return parseSelector(selector).some((chain) => matchesChain(this, chain));
  }

  querySelectorAll(selector) {
    const chains = parseSelector(selector);
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (chains.some((chain) => matchesChain(child, chain))) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  click() {
    this.clickCount += 1;
    if (this.onClick) this.onClick();
    this.clickListeners.forEach((listener) => listener());
  }
}

class FakeDocument {
  constructor(location) {
    this.location = location;
    this.documentElement = new FakeElement("html");
    this.body = this.documentElement.appendChild(new FakeElement("body"));
  }

  createElement(tagName) {
    return new FakeElement(tagName);
  }

  getElementById(id) {
    return this.querySelector(`#${id}`);
  }

  querySelectorAll(selector) {
    const root = this.documentElement;
    return [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function h(tagName, props = {}, ...children) {
  const el = new FakeElement(tagName);
  for (const [key, value] of Object.entries(props)) {
    if (key === "style") Object.assign(el.style, value);
    else if (key === "offsetHeight" || key === "offsetTop") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children) {
    if (typeof child === "string") el.appendText(child);
    else el.appendChild(child);
  }
  return el;
}

function createMemoryStorage() {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
  };
}

function createFakeWin(pathname) {
  const listeners = [];
  const frames = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let nextFrame = 1;
  let nextInterval = 1;
  let nextTimeout = 1;
  const win = {
    now: 0,
    location: {
      pathname,
      replaced: [],
      replace(path) {
        this.replaced.push(path);
      },
    },
    sessionStorage: createMemoryStorage(),
    observers: [],
    listeners,
    frames,
    intervals,
    timeouts,
    setInterval(callback, delay) {
      intervals.set(nextInterval, { callback, delay });
      return nextInterval++;
    },
    clearInterval: (id) => intervals.delete(id),
    setTimeout(callback, delay) {
      timeouts.set(nextTimeout, { callback, delay });
      return nextTimeout++;
    },
    clearTimeout: (id) => timeouts.delete(id),
    addEventListener: (type, listener) => listeners.push({ type, listener }),
    removeEventListener: (type, listener) => {
      const index = listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    requestAnimationFrame(callback) {
      frames.set(nextFrame, callback);
      return nextFrame++;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    flushFrames() {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback());
    },
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.observing = false;
        win.observers.push(this);
      }
      observe() {
        this.observing = true;
      }
      disconnect() {
        this.observing = false;
      }
    },
  };
  win.performance = { now: () => win.now };
  return win;
}

const TWEET_HEIGHT = 100;

function tweetCell(id, row, { author = "alice" } = {}) {
  const cell = h(
    "div",
    { "data-testid": "cellInnerDiv", style: { transform: `translateY(${row * TWEET_HEIGHT}px)` }, offsetHeight: TWEET_HEIGHT },
    h(
      "article",
      { "data-testid": "tweet" },
      h(
        "div",
        { "data-testid": "User-Name" },
        h("a", { href: `/${author}` }, author),
        h("a", { href: `/${author}/status/${id}` }, h("time", { datetime: "2026-12-16T08:00:00.000Z" }, "1h"))
      ),
      h("div", { "data-testid": "tweetText" }, `Post ${id}`)
    )
  );
  cell.tweetId = id;
  return cell;
}

function loaderCell(row) {
  return h(
    "div",
    { "data-testid": "cellInnerDiv", style: { transform: `translateY(${row * TWEET_HEIGHT}px)` }, offsetHeight: 40 },
    h("div", { role: "progressbar" })
  );
}

const tweetRows = (ids, firstRow = 0) => ids.map((id, i) => tweetCell(id, firstRow + i));

/* Builds the parts of an X page the extension touches: home tabs and a virtualized timeline. */
function createXPage({ pathname = "/home", selectedTab = "following", cells = [] } = {}) {
  const win = createFakeWin(pathname);
  const doc = new FakeDocument(win.location);

  const forYouTab = h("div", { role: "tab", "aria-selected": String(selectedTab === "forYou") }, "For you");
  const followingTab = h("div", { role: "tab", "aria-selected": String(selectedTab === "following") }, "Following");
  const forYouWrapper = h("div", { role: "presentation" }, forYouTab);
  const tablist = h("div", { role: "tablist" }, forYouWrapper, h("div", { role: "presentation" }, followingTab));
  const wrapper = h("div", { style: { position: "relative", minHeight: "5000px" } }, ...cells);
  const timeline = h("div", { "aria-label": "Timeline: Your Home Timeline" }, wrapper);
  const section = h("section", { role: "region" }, timeline);
  doc.body.appendChild(h("main", {}, h("div", { "data-testid": "primaryColumn" }, tablist, section)));

  return {
    win,
    doc,
    root: doc.documentElement,
    forYouTab,
    forYouWrapper,
    followingTab,
    wrapper,
    timeline,
    section,
    setCells(nextCells) {
      for (const cell of [...wrapper.children]) cell.remove();
      for (const cell of nextCells) wrapper.appendChild(cell);
    },
    navigate(path) {
      win.location.pathname = path;
    },
    visibleIds: () => wrapper.children.filter((cell) => cell.dataset.xnfBlocked !== "true").map((cell) => cell.tweetId),
    blockedIds: () => wrapper.children.filter((cell) => cell.dataset.xnfBlocked === "true").map((cell) => cell.tweetId),
    endCard: () => doc.getElementById("xnf-end-card"),
    windowLine: () => doc.querySelector(".xnf-end-card__window"),
    refreshButton: () => doc.querySelector(".xnf-end-card__refresh"),
    replayView: () => doc.getElementById("xnf-edition-view"),
    replayedIds: () => doc.querySelectorAll("[data-xnf-post-id]").map((post) => post.getAttribute("data-xnf-post-id")),
    bannerText: () => doc.querySelector(".xnf-edition-banner__meta").textContent,
    pinTab: (tab) => tablist.appendChild(h("div", { role: "presentation" }, tab)).children[0],
    selectTab(selected) {
      for (const tab of tablist.querySelectorAll('[role="tab"]')) {
        tab.setAttribute("aria-selected", String(tab === selected));
      }
    },
    switchToFollowing() {
      this.selectTab(followingTab);
    },
  };
}

function controllerFor(page, overrides = {}) {
  const settings = { ...State.DEFAULT_SETTINGS, ...overrides };
  const controller = Feed.createFeedController({ doc: page.doc, win: page.win, getSettings: () => settings });
  return { controller, settings };
}

const numberedIds = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => String(first + i));
const postIds = (edition) => edition.posts.map((post) => post.id);

function savedEdition(feedKey, ids, createdAt = NOW) {
  return {
    version: Edition.EDITION_SCHEMA_VERSION,
    feedKey,
    createdAt,
    posts: ids.map((id) => Edition.normalizePost({ id, text: `Post ${id}` })),
  };
}

/* The storage items that hold these editions. */
const editionItems = (...editions) =>
  Object.fromEntries(editions.map((edition) => [Edition.editionStorageKey(edition.feedKey), edition]));

function xnfAttributesIn(doc) {
  const all = [];
  const visit = (el) => {
    all.push(el);
    el.children.forEach(visit);
  };
  visit(doc.documentElement);
  return all.flatMap((el) => [...el.attributes.keys()].filter((name) => name.startsWith("data-xnf-")));
}

let fakeChrome;

beforeEach((t) => {
  fakeChrome = createFakeChrome();
  globalThis.chrome = fakeChrome;
  t.mock.method(console, "warn", () => {});
});

afterEach(() => {
  delete globalThis.chrome;
});

describe("manifest.json", () => {
  const manifest = JSON.parse(readText("manifest.json"));

  test("is a Manifest V3 extension with only the storage permission", () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.name, "X Newspaper Feed");
    assert.equal(manifest.version, "1.0.0");
    assert.deepEqual(manifest.permissions, ["storage"]);
    assert.equal(manifest.host_permissions, undefined);
  });

  test("injects styles and scripts at document_start on x.com and twitter.com", () => {
    const [contentScript] = manifest.content_scripts;

    assert.equal(manifest.content_scripts.length, 1);
    assert.deepEqual(contentScript.matches, ["https://x.com/*", "https://twitter.com/*"]);
    assert.deepEqual(contentScript.css, ["styles.css"]);
    assert.deepEqual(contentScript.js, ["state.js", "edition.js", "feed.js", "content.js"]);
    assert.equal(contentScript.run_at, "document_start");
  });

  test("references only files that exist", () => {
    const referenced = [
      manifest.action.default_popup,
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
      ...manifest.content_scripts.flatMap((script) => [...script.css, ...script.js]),
    ];

    const missing = referenced.filter((path) => !existsSync(join(ROOT, path)));

    assert.deepEqual(missing, []);
  });

  test("popup.html references only files that exist", () => {
    const html = readText(manifest.action.default_popup);
    const referenced = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);

    const missing = referenced.filter((path) => !existsSync(join(ROOT, path)));

    assert.deepEqual(referenced.filter((path) => path.endsWith(".js")), ["state.js", "edition.js", "popup.js"]);
    assert.deepEqual(missing, []);
  });
});

describe("icons", () => {
  for (const size of [16, 48, 128]) {
    test(`icon${size}.png is a valid ${size}x${size} RGBA PNG`, () => {
      const bytes = readFileSync(join(ROOT, `icons/icon${size}.png`));

      assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.equal(bytes.toString("ascii", 12, 16), "IHDR");
      assert.equal(bytes.readUInt32BE(16), size);
      assert.equal(bytes.readUInt32BE(20), size);
      assert.equal(bytes[25], 6);
    });
  }
});

describe("state.js", () => {
  test("defaults to a 10-post Following edition every 5 hours with the trending sidebar hidden", () => {
    assert.deepEqual(State.DEFAULT_SETTINGS, {
      enabled: true,
      feedMode: "following",
      listId: "",
      tweetLimit: 10,
      editionWindowHours: 5,
      hideTrending: true,
    });
  });

  test("is exposed on globalThis for extension pages", () => {
    assert.equal(globalThis.XNewspaperState, State);
  });

  for (const [input, expected] of [
    ["https://x.com/i/lists/1234567890", "1234567890"],
    ["twitter.com/i/lists/1234567890?s=20", "1234567890"],
    ["https://mobile.twitter.com/i/lists/42/members", "42"],
    ["/i/lists/1234567890", "1234567890"],
    ["  1234567890  ", "1234567890"],
    [1234567890, "1234567890"],
  ]) {
    test(`parseListId extracts the ID from ${JSON.stringify(input)}`, () => {
      assert.equal(State.parseListId(input), expected);
    });
  }

  for (const input of ["", "   ", "lists", "https://x.com/home", "https://example.com/i/lists/123", "12ab", null, undefined, {}]) {
    test(`parseListId rejects ${JSON.stringify(input) ?? String(input)}`, () => {
      assert.equal(State.parseListId(input), "");
    });
  }

  for (const [input, expected] of [
    [15, 15],
    ["20", 20],
    [0, 1],
    [-4, 1],
    [250, 100],
    [12.6, 13],
    ["abc", 10],
    ["", 10],
    [null, 10],
    [Number.NaN, 10],
  ]) {
    test(`clampTweetLimit(${String(input) || '""'}) is ${expected}`, () => {
      assert.equal(State.clampTweetLimit(input), expected);
    });
  }

  for (const [input, expected] of [
    [5, 5],
    ["12", 12],
    [0, 0],
    ["0", 0],
    [-3, 0],
    [24, 24],
    [48, 24],
    [2.4, 2],
    ["abc", 5],
    ["", 5],
    [null, 5],
    [Number.NaN, 5],
  ]) {
    test(`clampWindowHours(${JSON.stringify(input) ?? input}) [${typeof input}] is ${expected}`, () => {
      assert.equal(State.clampWindowHours(input), expected);
    });
  }

  test("normalizeSettings sanitizes every field and drops unknown keys", () => {
    const normalized = State.normalizeSettings({
      enabled: "yes",
      feedMode: "for-you",
      listId: "https://x.com/i/lists/77",
      tweetLimit: 500,
      editionWindowHours: 99,
      hideTrending: false,
      extra: 1,
    });

    assert.deepEqual(normalized, {
      enabled: true,
      feedMode: "following",
      listId: "77",
      tweetLimit: 100,
      editionWindowHours: 24,
      hideTrending: false,
    });
  });

  test("normalizeSettings keeps a window of 0, which turns the edition lock off", () => {
    assert.equal(State.normalizeSettings({ editionWindowHours: 0 }).editionWindowHours, 0);
  });

  const listSettings = { feedMode: "list", listId: "42" };
  for (const [pathname, settings, expected] of [
    ["/", {}, { kind: "home" }],
    ["/home", {}, { kind: "home" }],
    ["/home/", {}, { kind: "home" }],
    ["/home", { feedMode: "list", listId: "" }, { kind: "home" }],
    ["/", listSettings, { kind: "redirect-list", targetPath: "/i/lists/42" }],
    ["/home", listSettings, { kind: "redirect-list", targetPath: "/i/lists/42" }],
    ["/i/lists/987", {}, { kind: "list", listId: "987" }],
    ["/i/lists/987/", listSettings, { kind: "list", listId: "987" }],
    ["/i/lists/987/members", {}, { kind: "passthrough" }],
    ["/search", listSettings, { kind: "passthrough" }],
    ["/messages", {}, { kind: "passthrough" }],
    ["/messages/123-456", {}, { kind: "passthrough" }],
    ["/alice/status/123", {}, { kind: "passthrough" }],
    ["/i/web/status/123", {}, { kind: "passthrough" }],
    ["/i/bookmarks", {}, { kind: "passthrough" }],
    ["/notifications", {}, { kind: "passthrough" }],
    ["/settings/account", {}, { kind: "passthrough" }],
    ["/alice", listSettings, { kind: "passthrough" }],
    ["/compose/post", listSettings, { kind: "overlay" }],
    ["/compose/post/media", {}, { kind: "overlay" }],
    ["/compose/tweet", {}, { kind: "overlay" }],
    ["/compose/articles", {}, { kind: "passthrough" }],
  ]) {
    test(`classifyRoute(${pathname}, ${JSON.stringify(settings)}) is ${expected.kind}`, () => {
      assert.deepEqual(State.classifyRoute(pathname, settings), expected);
    });
  }

  test("applySettingsToRoot writes on/off data attributes", () => {
    const root = { dataset: {} };

    State.applySettingsToRoot(root, { enabled: false, hideTrending: true });

    assert.deepEqual(root.dataset, { xnfEnabled: "off", xnfHideTrending: "on" });
  });

  test("loadSettings returns defaults when nothing is stored", async () => {
    assert.deepEqual(await State.loadSettings(fakeChrome.storage.sync), State.DEFAULT_SETTINGS);
  });

  test("loadSettings returns normalized stored values", async () => {
    fakeChrome.data.feedMode = "list";
    fakeChrome.data.listId = "42";
    fakeChrome.data.tweetLimit = "999";
    fakeChrome.data.editionWindowHours = "12";

    const settings = await State.loadSettings(fakeChrome.storage.sync);

    assert.deepEqual(settings, {
      ...State.DEFAULT_SETTINGS,
      feedMode: "list",
      listId: "42",
      tweetLimit: 100,
      editionWindowHours: 12,
    });
  });

  test("loadSettings falls back to defaults when storage reports an error", async () => {
    globalThis.chrome = createFakeChrome({ enabled: false }, { getError: "quota" });

    const settings = await State.loadSettings(globalThis.chrome.storage.sync);

    assert.deepEqual(settings, State.DEFAULT_SETTINGS);
    assert.equal(console.warn.mock.callCount(), 1);
  });

  test("loadSettings supports promise-based storage areas", async () => {
    const storageArea = { get: async () => ({ tweetLimit: 30 }) };

    assert.equal((await State.loadSettings(storageArea)).tweetLimit, 30);
  });

  test("saveSettings stores only valid known keys in normalized form", async () => {
    const result = await State.saveSettings(fakeChrome.storage.sync, {
      listId: "https://x.com/i/lists/55",
      tweetLimit: 0,
      editionWindowHours: 30,
      feedMode: "nonsense",
      extra: true,
    });

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(fakeChrome.data, { listId: "55", tweetLimit: 1, editionWindowHours: 24 });
  });

  test("saveSettings reports failures without throwing", async () => {
    globalThis.chrome = createFakeChrome({}, { setError: "write failed" });

    const result = await State.saveSettings(globalThis.chrome.storage.sync, { enabled: false });

    assert.equal(result.ok, false);
    assert.match(result.error.message, /write failed/);
  });

  test("extractChangedSettings returns null when no known setting changed", () => {
    assert.equal(State.extractChangedSettings({ other: { newValue: 1 } }, State.DEFAULT_SETTINGS), null);
  });

  test("extractChangedSettings merges changes and reverts removed keys to defaults", () => {
    const current = { ...State.DEFAULT_SETTINGS, tweetLimit: 30, editionWindowHours: 1, hideTrending: false };

    const next = State.extractChangedSettings(
      {
        feedMode: { newValue: "list" },
        listId: { newValue: "9" },
        tweetLimit: { oldValue: 30 },
        editionWindowHours: { oldValue: 1, newValue: 12 },
      },
      current
    );

    assert.deepEqual(next, {
      ...State.DEFAULT_SETTINGS,
      feedMode: "list",
      listId: "9",
      editionWindowHours: 12,
      hideTrending: false,
    });
  });
});

describe("edition.js window", () => {
  const edition = savedEdition("home", numberedIds(1, 10));

  for (const [hours, expected] of [
    [5, 5 * HOUR_MS],
    ["3", 3 * HOUR_MS],
    [0, 0],
    [-1, 0],
    [Number.NaN, 0],
    [undefined, 0],
  ]) {
    test(`windowDurationMs(${JSON.stringify(hours) ?? hours}) [${typeof hours}] is ${expected}`, () => {
      assert.equal(Edition.windowDurationMs(hours), expected);
    });
  }

  test("an edition expires its window after it was created, and never without a window", () => {
    assert.equal(Edition.getEditionExpiresAt(edition, 5), NOW + 5 * HOUR_MS);
    assert.equal(Edition.getEditionExpiresAt(edition, 0), 0);
    assert.equal(Edition.getEditionExpiresAt(null, 5), 0);
  });

  for (const [name, candidate, hours, nowMs, expected] of [
    ["just before its window ends", edition, 5, NOW + 5 * HOUR_MS - 1, true],
    ["the moment its window ends", edition, 5, NOW + 5 * HOUR_MS, false],
    ["after the window is lengthened", edition, 12, NOW + 6 * HOUR_MS, true],
    ["with the window off", edition, 0, NOW, false],
    ["when there is no edition", null, 5, NOW, false],
    ["without a list of posts", { createdAt: NOW }, 5, NOW, false],
  ]) {
    test(`isEditionActive is ${expected} ${name}`, () => {
      assert.equal(Edition.isEditionActive(candidate, hours, nowMs), expected);
    });
  }

  test("an edition is sealed once it holds the post limit, and only while active", () => {
    assert.equal(Edition.isEditionSealed(edition, 10, 5, NOW), true);
    assert.equal(Edition.isEditionSealed(edition, 11, 5, NOW), false);
    assert.equal(Edition.isEditionSealed(edition, 10, 5, NOW + 5 * HOUR_MS), false);
  });

  for (const [remainingMs, expected] of [
    [5 * HOUR_MS, "5h"],
    [4 * HOUR_MS + 59 * MINUTE_MS + 59_000, "4h 59m"],
    [59 * MINUTE_MS, "59m"],
    [MINUTE_MS, "1m"],
    [MINUTE_MS - 1, "< 1m"],
    [0, "0m"],
    [-HOUR_MS, "0m"],
    [Number.NaN, "0m"],
  ]) {
    test(`formatTimeRemaining(${remainingMs}) is "${expected}"`, () => {
      assert.equal(Edition.formatTimeRemaining(remainingMs), expected);
    });
  }

  test("formatUnlockClock shows hours and minutes, or nothing for an invalid time", () => {
    assert.match(Edition.formatUnlockClock(NOW), /^\d{1,2}\D\d{2}/);
    assert.equal(Edition.formatUnlockClock(Number.NaN), "");
    assert.equal(Edition.formatUnlockClock(8.64e15 + 1), "");
  });

  for (const [name, postedAt, expected] of [
    ["seconds old", new Date(NOW - 59_000), "now"],
    ["minutes old", new Date(NOW - 5 * MINUTE_MS - 59_000), "5m"],
    ["hours old", new Date(NOW - 23 * HOUR_MS), "23h"],
    ["days old", new Date(2026, 11, 12, 12), "Dec 12"],
    ["from an earlier year", new Date(2025, 5, 1, 12), "Jun 1, 2025"],
  ]) {
    test(`formatPostAge shows a post ${name} as "${expected}", whatever X displayed when it was saved`, () => {
      const post = { timestampIso: postedAt.toISOString(), timestampText: "2s" };

      assert.equal(Edition.formatPostAge(post, NOW), expected);
    });
  }

  for (const [name, timestampIso] of [
    ["has no timestamp", ""],
    ["is dated ahead of this computer's clock", new Date(NOW + MINUTE_MS).toISOString()],
  ]) {
    test(`formatPostAge falls back to X's own text when a post ${name}`, () => {
      assert.equal(Edition.formatPostAge({ timestampIso, timestampText: "2h" }, NOW), "2h");
    });
  }
});

describe("edition.js sanitizers", () => {
  for (const url of [
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.com",
    "/\\evil.com",
    "\\\\evil.com",
    "/\t/evil.com",
    "https:/evil.com",
    "evil.com",
    "",
    null,
    { toString: () => "/alice" },
  ]) {
    test(`sanitizeHref rejects ${JSON.stringify(url)}`, () => {
      assert.equal(Edition.sanitizeHref(url), "");
    });
  }

  for (const url of ["/alice/status/1", "https://x.com/alice", "http://example.com/a?b=c#d"]) {
    test(`sanitizeHref keeps ${url}`, () => {
      assert.equal(Edition.sanitizeHref(url), url);
    });
  }

  for (const url of [
    "javascript:alert(1)",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "http://pbs.twimg.com/a.jpg",
    "//pbs.twimg.com/a.jpg",
    "/a.jpg",
    "https://pbs.twimg.com\\@evil.com/a.jpg",
  ]) {
    test(`sanitizeImageSrc rejects ${JSON.stringify(url)}`, () => {
      assert.equal(Edition.sanitizeImageSrc(url), "");
    });
  }

  test("sanitizeImageSrc keeps https images", () => {
    const url = "https://pbs.twimg.com/media/abc?format=jpg&name=small";

    assert.equal(Edition.sanitizeImageSrc(url), url);
  });
});

describe("edition.js snapshots", () => {
  const cellWith = (...content) =>
    h("div", { "data-testid": "cellInnerDiv" }, h("article", { "data-testid": "tweet" }, ...content));
  const avatar = (src) => h("div", { "data-testid": "Tweet-User-Avatar" }, h("img", { src }));
  const primaryHeader = () =>
    h(
      "div",
      { "data-testid": "User-Name" },
      h("a", { href: "/alice" }, "Alice A."),
      h("a", { href: "/alice" }, "@alice"),
      h("span", {}, "·"),
      h("a", { href: "/alice/status/123" }, h("time", { datetime: "2026-12-16T07:00:00.000Z" }, "1h"))
    );
  const tweetText = (...content) => h("div", { "data-testid": "tweetText" }, ...content);
  const photo = (src, alt) => h("div", { "data-testid": "tweetPhoto" }, h("img", { src, alt }));
  const quoteCard = () =>
    h(
      "div",
      { role: "link" },
      avatar("https://pbs.twimg.com/profile_images/bob.jpg"),
      h("div", { "data-testid": "User-Name" }, h("span", {}, "Bob"), h("span", {}, "@bob"), h("time", {}, "3h")),
      tweetText("Quoted words"),
      photo("https://pbs.twimg.com/media/quoted.jpg", "Quoted photo")
    );

  test("copies the author, link, time, text, photos and social context of a post", () => {
    const cell = cellWith(
      h("span", { "data-testid": "socialContext" }, "Carol reposted"),
      avatar("https://pbs.twimg.com/profile_images/alice.jpg"),
      primaryHeader(),
      tweetText("Hello world"),
      photo("https://pbs.twimg.com/media/one.jpg", "A lake"),
      photo("https://pbs.twimg.com/media/two.jpg", "A hill")
    );

    assert.deepEqual(Edition.extractPostSnapshot(cell, "123"), {
      id: "123",
      url: "/alice/status/123",
      authorName: "Alice A.",
      authorHandle: "@alice",
      authorUrl: "/alice",
      avatarUrl: "https://pbs.twimg.com/profile_images/alice.jpg",
      timestampText: "1h",
      timestampIso: "2026-12-16T07:00:00.000Z",
      socialContext: "Carol reposted",
      text: "Hello world",
      media: [
        { src: "https://pbs.twimg.com/media/one.jpg", alt: "A lake" },
        { src: "https://pbs.twimg.com/media/two.jpg", alt: "A hill" },
      ],
      hasVideo: false,
      card: null,
      quote: null,
    });
  });

  test("keeps a quoted tweet's text and photos out of the post quoting it", () => {
    const cell = cellWith(avatar("https://pbs.twimg.com/profile_images/alice.jpg"), primaryHeader(), tweetText("My take"), quoteCard());

    const post = Edition.extractPostSnapshot(cell, "123");

    assert.equal(post.text, "My take");
    assert.deepEqual(post.media, []);
    assert.deepEqual(post.quote, { authorName: "Bob", authorHandle: "@bob", text: "Quoted words" });
  });

  test("does not borrow the quoted text when the quoting post has none of its own", () => {
    const post = Edition.extractPostSnapshot(cellWith(primaryHeader(), quoteCard()), "123");

    assert.equal(post.text, "");
    assert.equal(post.authorHandle, "@alice");
    assert.equal(post.avatarUrl, "");
    assert.equal(post.quote.text, "Quoted words");
  });

  test("reads emoji images as their alt text, in place", () => {
    const wave = h("img", { src: "https://abs-0.twimg.com/emoji/v2/svg/1f44b.svg", alt: "👋" });

    const post = Edition.extractPostSnapshot(cellWith(primaryHeader(), tweetText("Hi ", wave, " there")), "123");

    assert.equal(post.text, "Hi 👋 there");
  });

  test("flags posts with video", () => {
    const cell = cellWith(primaryHeader(), h("div", { "data-testid": "videoPlayer" }));

    assert.equal(Edition.extractPostSnapshot(cell, "123").hasVideo, true);
  });

  describe("link cards", () => {
    const cardWrapper = (...content) => h("div", { "data-testid": "card.wrapper" }, ...content);
    const cardIn = (...content) =>
      Edition.extractPostSnapshot(cellWith(primaryHeader(), tweetText("Read this"), cardWrapper(...content)), "123").card;

    test("copies the link, headline and domain of a small card", () => {
      const card = cardIn(
        h(
          "a",
          { href: "https://t.co/abc" },
          h("span", {}, "example.com"),
          h("span", {}, "A headline"),
          h("span", {}, "A longer description")
        )
      );

      assert.deepEqual(card, { url: "https://t.co/abc", title: "A headline", domain: "example.com" });
    });

    test("reads a large card's headline and domain from its link label", () => {
      const card = cardIn(h("a", { href: "https://t.co/abc", "aria-label": "example.com A headline" }, h("img", {})));

      assert.deepEqual(card, { url: "https://t.co/abc", title: "A headline", domain: "example.com" });
    });

    test("skips polls, which share the card wrapper but link nowhere", () => {
      assert.equal(cardIn(h("div", { "data-testid": "cardPoll" }, h("span", {}, "Yes"), h("span", {}, "No"))), null);
    });

    test("drops a card link that is not http", () => {
      const card = cardIn(h("a", { href: "javascript:alert(1)" }, h("span", {}, "A headline")));

      assert.equal(card.url, "");
    });
  });

  test("drops image URLs that are not https", () => {
    const cell = cellWith(avatar("javascript:alert(1)"), primaryHeader(), photo("data:image/png;base64,AAAA", ""));

    const post = Edition.extractPostSnapshot(cell, "123");

    assert.equal(post.avatarUrl, "");
    assert.deepEqual(post.media, []);
  });

  test("returns null for cells without a tweet", () => {
    assert.equal(Edition.extractPostSnapshot(loaderCell(0), "1"), null);
    assert.equal(Edition.extractPostSnapshot(null, "1"), null);
  });
});

describe("edition.js storage", () => {
  test("normalizeEditionsMap keeps only valid editions young enough for the longest window", () => {
    const home = savedEdition("home", ["1", "2"], NOW - 24 * HOUR_MS);

    const editions = Edition.normalizeEditionsMap(
      {
        home,
        "list:1": savedEdition("list:1", ["1"], NOW - 24 * HOUR_MS - 1),
        "list:2": savedEdition("list:2", ["1"], NOW + 2 * MINUTE_MS),
        "list:3": savedEdition("list:other", ["1"]),
        "list:4": { ...savedEdition("list:4", ["1"]), version: 99 },
        "list:5": { ...savedEdition("list:5", ["1"]), createdAt: "yesterday" },
        "list:6": "not an edition",
      },
      NOW
    );

    assert.deepEqual(editions, { home });
  });

  test("normalizeEditionsMap drops repeated and unusable posts", () => {
    const edition = savedEdition("home", ["1", "2"]);
    const raw = { ...edition, posts: [edition.posts[0], { id: "" }, null, edition.posts[0], edition.posts[1]] };

    const { home } = Edition.normalizeEditionsMap({ home: raw }, NOW);

    assert.deepEqual(postIds(home), ["1", "2"]);
  });

  for (const raw of [undefined, null, "text", []]) {
    test(`normalizeEditionsMap(${JSON.stringify(raw) ?? raw}) is empty`, () => {
      assert.deepEqual(Edition.normalizeEditionsMap(raw, NOW), {});
    });
  }

  test("saved editions load back unchanged", async () => {
    const editions = { home: savedEdition("home", ["1", "2"]), "list:42": savedEdition("list:42", ["3"]) };

    const result = await Edition.saveEditions(fakeChrome.storage.local, editions, NOW);

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(await Edition.loadEditions(fakeChrome.storage.local, NOW), editions);
  });

  test("saving or clearing one feed leaves the others alone", async () => {
    const home = savedEdition("home", ["1"]);
    const list = savedEdition("list:42", ["2"]);
    const area = fakeChrome.storage.local;

    await Edition.saveFeedEdition(area, "home", home, NOW);
    await Edition.saveFeedEdition(area, "list:42", list, NOW);
    const afterSaving = { ...fakeChrome.localData };
    const result = await Edition.clearFeedEdition(area, "home");

    assert.deepEqual(afterSaving, editionItems(home, list));
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(fakeChrome.localData, editionItems(list));
  });

  test("saveFeedEdition and clearFeedEdition report failures without throwing", async () => {
    globalThis.chrome = createFakeChrome({}, { setError: "quota" });
    const area = globalThis.chrome.storage.local;

    const saved = await Edition.saveFeedEdition(area, "home", savedEdition("home", ["1"]), NOW);
    const cleared = await Edition.clearFeedEdition(area, "home");

    assert.match(saved.error.message, /quota/);
    assert.match(cleared.error.message, /quota/);
  });

  test("editions from the older shared map load until the feed has a key of its own", async () => {
    const [oldHome, newHome] = [savedEdition("home", ["1"]), savedEdition("home", ["2"])];
    const list = savedEdition("list:42", ["3"]);
    Object.assign(fakeChrome.localData, {
      [Edition.EDITION_STORAGE_KEY]: { home: oldHome, "list:42": list },
      ...editionItems(newHome),
    });

    const editions = await Edition.loadEditions(fakeChrome.storage.local, NOW);

    assert.deepEqual(editions, { home: newHome, "list:42": list });
  });

  test("extractChangedEditions applies saves and removals, and ignores unrelated changes", () => {
    const current = { home: savedEdition("home", ["1"]), "list:7": savedEdition("list:7", ["7"]) };
    const list = savedEdition("list:42", ["2"]);

    const next = Edition.extractChangedEditions(
      { "xnfEdition:home": { oldValue: current.home }, "xnfEdition:list:42": { newValue: list }, other: { newValue: 1 } },
      current,
      NOW
    );

    assert.deepEqual(next, { "list:7": current["list:7"], "list:42": list });
    assert.equal(Edition.extractChangedEditions({ other: { newValue: 1 } }, current, NOW), null);
  });

  test("loadEditions falls back to no editions when storage reports an error", async () => {
    globalThis.chrome = createFakeChrome({}, { getError: "corrupt" });

    assert.deepEqual(await Edition.loadEditions(globalThis.chrome.storage.local, NOW), {});
    assert.equal(console.warn.mock.callCount(), 1);
  });

  test("saveEditions reports failures without throwing", async () => {
    globalThis.chrome = createFakeChrome({}, { setError: "quota" });

    const result = await Edition.saveEditions(globalThis.chrome.storage.local, {}, NOW);

    assert.equal(result.ok, false);
    assert.match(result.error.message, /quota/);
  });
});

describe("edition.js view", () => {
  function renderInto(doc, edition, options = {}) {
    const view = Edition.renderEditionView(doc, { edition, limit: 10, windowHours: 5, nowMs: NOW, ...options });
    if (!view.parentNode) doc.body.appendChild(view);
    return view;
  }

  test("shows the first posts up to the limit and when the next edition unlocks", () => {
    const { doc } = createXPage();

    const view = renderInto(doc, savedEdition("home", ["1", "2", "3"]), { limit: 2, nowMs: NOW + HOUR_MS });

    const texts = view.querySelectorAll(".xnf-post__text").map((el) => el.textContent);
    assert.deepEqual(texts, ["Post 1", "Post 2"]);
    assert.match(view.querySelector(".xnf-edition-banner__meta").textContent, /^Showing the same 2 posts · Next edition in 4h/);
  });

  test("shows everything saved with a post and links it to the original", () => {
    const { doc } = createXPage();
    const post = {
      ...savedEdition("home", ["7"]).posts[0],
      url: "/alice/status/7",
      authorName: "Alice",
      authorHandle: "@alice",
      authorUrl: "/alice",
      avatarUrl: "https://pbs.twimg.com/profile_images/alice.jpg",
      timestampIso: new Date(NOW - 2 * HOUR_MS).toISOString(),
      socialContext: "Carol reposted",
      media: [
        { src: "https://pbs.twimg.com/media/one.jpg", alt: "A lake" },
        { src: "https://pbs.twimg.com/media/two.jpg", alt: "A hill" },
      ],
      hasVideo: true,
      card: { url: "https://t.co/abc", title: "A headline", domain: "example.com" },
      quote: { authorName: "Bob", authorHandle: "@bob", text: "Quoted words" },
    };

    const view = renderInto(doc, { ...savedEdition("home", []), posts: [post] });

    const textOf = (selector) => view.querySelector(selector).textContent;
    const hrefOf = (selector) => view.querySelector(selector).getAttribute("href");
    const photos = view.querySelectorAll(".xnf-post__media-img").map((img) => [img.getAttribute("src"), img.getAttribute("alt")]);
    assert.equal(textOf(".xnf-post__context"), "Carol reposted");
    assert.equal(view.querySelector("img.xnf-post__avatar").getAttribute("src"), post.avatarUrl);
    assert.equal(textOf(".xnf-post__byline"), "Alice@alice");
    assert.equal(hrefOf(".xnf-post__byline a"), "/alice");
    assert.equal(textOf(".xnf-post__time time"), "2h");
    assert.equal(hrefOf(".xnf-post__time"), "/alice/status/7");
    assert.equal(textOf(".xnf-post__text"), "Post 7");
    assert.deepEqual(photos, post.media.map(({ src, alt }) => [src, alt]));
    assert.equal(hrefOf(".xnf-post__video-badge"), "/alice/status/7");
    assert.equal(hrefOf(".xnf-post__card"), "https://t.co/abc");
    assert.equal(textOf(".xnf-post__card-title"), "A headline");
    assert.equal(textOf(".xnf-post__card-domain"), "example.com");
    assert.equal(textOf(".xnf-post__quote"), "Bob@bobQuoted words");
    assert.equal(textOf(".xnf-post__open"), "Open post on X");
    assert.equal(hrefOf(".xnf-post__open"), "/alice/status/7");
  });

  test("post ages keep counting on the same post cards", () => {
    const { doc } = createXPage();
    const edition = savedEdition("home", ["1", "2"]);
    for (const post of edition.posts) post.timestampIso = new Date(NOW - 30 * MINUTE_MS).toISOString();
    const view = renderInto(doc, edition);
    const ages = () => view.querySelectorAll("time").map((time) => time.textContent);
    const cards = view.querySelectorAll(".xnf-post");
    const agesAtFirst = ages();

    renderInto(doc, edition, { nowMs: NOW + 4 * HOUR_MS });

    const cardsAfter = view.querySelectorAll(".xnf-post");
    assert.deepEqual(agesAtFirst, ["30m", "30m"]);
    assert.deepEqual(ages(), ["4h", "4h"]);
    assert.equal(cardsAfter.length, 2);
    assert.ok(cardsAfter.every((card, i) => card === cards[i]));
  });

  test("renders hostile post data as inert text and drops unsafe URLs", () => {
    const { doc } = createXPage();
    const markup = "<img src=x onerror=alert(1)>";
    const hostile = {
      id: "1",
      url: "javascript:alert(1)",
      authorName: markup,
      authorUrl: "/\\evil.com",
      avatarUrl: "data:image/svg+xml,<svg onload=alert(1)>",
      text: markup,
      media: [{ src: "javascript:alert(1)", alt: markup }],
      hasVideo: true,
      card: { url: "javascript:alert(1)", title: markup },
      quote: { text: markup },
    };

    const view = renderInto(doc, { ...savedEdition("home", []), posts: [hostile] });

    assert.equal(view.querySelector(".xnf-post__text").textContent, markup);
    assert.equal(view.querySelector(".xnf-post__quote-text").textContent, markup);
    assert.equal(view.querySelector(".xnf-post__card-title").textContent, markup);
    assert.deepEqual(view.querySelectorAll("a, img"), []);
  });

  test("rendering the same edition again writes nothing to the page", () => {
    const { doc } = createXPage();
    const edition = savedEdition("home", ["1", "2"]);
    const view = renderInto(doc, edition, { nowMs: NOW + 1000 });
    const writesBefore = domWrites;

    const again = renderInto(doc, structuredClone(edition), { nowMs: NOW + 2000 });

    assert.equal(again, view);
    assert.equal(domWrites, writesBefore);
  });
});

describe("feed.js helpers", () => {
  test("is exposed on globalThis for the content script", () => {
    assert.equal(globalThis.XNewspaperFeed, Feed);
  });

  test("extractTweetId prefers the primary tweet's timestamp link over quoted-tweet links", () => {
    const cell = h(
      "div",
      { "data-testid": "cellInnerDiv" },
      h(
        "article",
        { "data-testid": "tweet" },
        h("a", { href: "/bob/status/999/photo/1" }, "quoted photo"),
        h("div", { "data-testid": "User-Name" }, h("a", { href: "/alice/status/123" }, h("time", {}, "2h")))
      )
    );

    assert.equal(Feed.extractTweetId(cell), "123");
  });

  test("extractTweetId falls back to the status link in the tweet header", () => {
    const cell = h(
      "div",
      { "data-testid": "cellInnerDiv" },
      h(
        "article",
        { "data-testid": "tweet" },
        h("div", { "data-testid": "User-Name" }, h("a", { href: "/alice/status/321" }, "·"))
      )
    );

    assert.equal(Feed.extractTweetId(cell), "321");
  });

  test("extractTweetId fingerprints link-less tweets deterministically", () => {
    const makeCell = (text) =>
      h(
        "div",
        { "data-testid": "cellInnerDiv" },
        h(
          "article",
          { "data-testid": "tweet" },
          h("time", { datetime: "2026-12-16T08:00:00.000Z" }),
          h("div", { "data-testid": "tweetText" }, text)
        )
      );

    const first = Feed.extractTweetId(makeCell("Hello"));

    assert.match(first, /^fp:/);
    assert.equal(Feed.extractTweetId(makeCell("Hello")), first);
    assert.notEqual(Feed.extractTweetId(makeCell("Goodbye")), first);
  });

  test("extractTweetId returns null for cells without a tweet", () => {
    assert.equal(Feed.extractTweetId(loaderCell(0)), null);
    assert.equal(Feed.extractTweetId(h("div", { "data-testid": "cellInnerDiv" })), null);
    assert.equal(Feed.extractTweetId(null), null);
  });

  for (const [input, expected] of [
    ["translateY(1234.5px)", 1234.5],
    ["transform: translateY(0px);", 0],
    ["translate3d(0px, 1234.5px, 0px)", 1234.5],
    ["translate(0px, -20px)", -20],
    ["none", null],
    ["", null],
    [undefined, null],
  ]) {
    test(`parseTranslateY(${JSON.stringify(input)}) is ${expected}`, () => {
      assert.equal(Feed.parseTranslateY(input), expected);
    });
  }

  test("findHomeTabs identifies For You and Following by label", () => {
    const page = createXPage();

    const { forYouTab, followingTab } = Feed.findHomeTabs(page.doc);

    assert.equal(forYouTab, page.forYouTab);
    assert.equal(followingTab, page.followingTab);
  });

  test("findHomeTabs falls back to tab order on /home for other languages", () => {
    const page = createXPage();
    page.forYouTab.textContent = "Para ti";
    page.followingTab.textContent = "Siguiendo";

    const { forYouTab, followingTab } = Feed.findHomeTabs(page.doc);

    assert.equal(forYouTab, page.forYouTab);
    assert.equal(followingTab, page.followingTab);
  });

  test("findHomeTabs does not guess tabs on other pages", () => {
    const page = createXPage({ pathname: "/alice" });
    page.forYouTab.textContent = "Posts";
    page.followingTab.textContent = "Replies";

    const { forYouTab, followingTab } = Feed.findHomeTabs(page.doc);

    assert.equal(forYouTab, null);
    assert.equal(followingTab, null);
  });
});

describe("feed controller", () => {
  function capReachedPage() {
    const page = createXPage({ cells: tweetRows(["1", "2", "3", "4", "5"]) });
    const { controller, settings } = controllerFor(page, { tweetLimit: 3 });
    controller.sync();
    return { page, controller, settings };
  }

  test("allows the first N posts and hides the rest", () => {
    const { page } = capReachedPage();

    assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    assert.deepEqual(page.blockedIds(), ["4", "5"]);
  });

  test("clamps the virtualized list to the bottom of the last allowed post", () => {
    const { page } = capReachedPage();

    assert.equal(page.wrapper.dataset.xnfClamped, "true");
    assert.equal(page.wrapper.style.height, "300px");
    assert.equal(page.wrapper.style.maxHeight, "300px");
    assert.equal(page.wrapper.style.minHeight, "0px");
    assert.equal(page.wrapper.style.overflow, "hidden");
  });

  test("adds an end card after the timeline, outside the virtualized cell list", () => {
    const { page } = capReachedPage();
    const card = page.endCard();

    assert.ok(card);
    assert.equal(card.parentNode, page.section);
    assert.equal(page.timeline.nextSibling, card);
    assert.equal(page.wrapper.querySelector("#xnf-end-card"), null);
  });

  test("end card names the edition size and links out without offering more posts", () => {
    const { page } = capReachedPage();
    const card = page.endCard();
    const links = card.querySelectorAll("a").map((link) => [link.textContent, link.getAttribute("href")]);

    assert.match(card.textContent, /End of today's feed/);
    assert.match(card.textContent, /You've read all 3 posts in this edition\./);
    assert.deepEqual(links, [
      ["Search", "/search"],
      ["Messages", "/messages"],
      ["Bookmarks", "/i/bookmarks"],
    ]);
    assert.deepEqual(card.querySelectorAll("button").map((button) => button.hidden), [true]);
    assert.doesNotMatch(card.textContent, /load more/i);
  });

  test("hides the loading spinner once the cap is reached", () => {
    const page = createXPage({ cells: [...tweetRows(["1", "2", "3", "4"]), loaderCell(4)] });
    const { controller } = controllerFor(page, { tweetLimit: 3 });

    controller.sync();

    assert.equal(page.wrapper.children[4].dataset.xnfBlocked, "true");
  });

  test("leaves the feed alone until the cap is reached", () => {
    const page = createXPage({ cells: [...tweetRows(["1", "2"]), loaderCell(2)] });
    const { controller } = controllerFor(page, { tweetLimit: 3 });

    controller.sync();

    assert.deepEqual(xnfAttributesIn(page.doc), ["data-xnf-for-you", "data-xnf-for-you"]);
    assert.equal(page.wrapper.style.minHeight, "5000px");
    assert.equal(page.endCard(), null);
  });

  test("keeps earlier posts visible when the virtualizer remounts them on scroll-up", () => {
    const { page, controller } = capReachedPage();
    page.setCells([tweetCell("3", 2), tweetCell("4", 3), tweetCell("5", 4), tweetCell("6", 5)]);
    controller.sync();

    page.setCells(tweetRows(["1", "2", "3", "4"]));
    controller.sync();

    assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    assert.deepEqual(page.blockedIds(), ["4"]);
    assert.equal(page.wrapper.style.height, "300px");
  });

  test("keeps the clamp height when the lowest allowed post is unmounted", () => {
    const { page, controller } = capReachedPage();

    page.setCells(tweetRows(["1"]));
    controller.sync();

    assert.equal(page.wrapper.style.height, "300px");
  });

  test("raising the limit releases more posts and removes the end card", () => {
    const { page, controller, settings } = capReachedPage();

    settings.tweetLimit = 10;
    controller.sync();

    assert.deepEqual(page.visibleIds(), ["1", "2", "3", "4", "5"]);
    assert.equal(page.endCard(), null);
    assert.equal(page.wrapper.style.minHeight, "5000px");
    assert.equal(page.wrapper.dataset.xnfClamped, undefined);
  });

  test("switches For You to Following, hiding the tab and masking the timeline meanwhile", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["f1", "f2", "f3", "f4"]) });
    const { controller } = controllerFor(page, { tweetLimit: 3 });

    controller.sync();

    assert.equal(page.followingTab.clickCount, 1);
    assert.equal(page.forYouTab.dataset.xnfForYou, "true");
    assert.equal(page.forYouWrapper.dataset.xnfForYou, "true");
    assert.equal(page.root.dataset.xnfSwitching, "true");
    assert.deepEqual(page.blockedIds(), []);
    assert.equal(page.endCard(), null);
  });

  test("does not spend the Following budget on For You posts", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["f1", "f2", "f3", "f4"]) });
    const { controller } = controllerFor(page, { tweetLimit: 3 });
    page.followingTab.onClick = () => {
      page.switchToFollowing();
      page.setCells(tweetRows(["a", "b", "c", "d"]));
    };
    controller.sync();

    controller.sync();

    assert.equal(page.root.dataset.xnfSwitching, undefined);
    assert.deepEqual(page.visibleIds(), ["a", "b", "c"]);
    assert.deepEqual(page.blockedIds(), ["d"]);
  });

  test("ignores lingering For You DOM cells if aria-selected flips before Following mounts", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["f1", "f2", "f3"]) });
    const { controller } = controllerFor(page, { tweetLimit: 3 });
    // The tab flips immediately, while old For You cells are still briefly in the DOM.
    page.followingTab.onClick = () => page.switchToFollowing();
    controller.sync();

    // Sync while old For You cells have not unmounted yet.
    controller.sync();
    assert.equal(controller.allowedCount, 0);
    assert.deepEqual(page.blockedIds(), ["f1", "f2", "f3"]);

    // Following cells arrive; full budget of 3 is still available.
    page.setCells(tweetRows(["a", "b", "c", "d"]));
    controller.sync();
    assert.deepEqual(page.visibleIds(), ["a", "b", "c"]);
    assert.deepEqual(page.blockedIds(), ["d"]);
  });

  test("rate-limits the Following click and unmasks after the last retry", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["f1"]) });
    const { controller } = controllerFor(page);

    controller.sync();
    controller.sync();
    const clicksBeforeRetry = page.followingTab.clickCount;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      page.win.now += Feed.SWITCH_RETRY_MS;
      controller.sync();
    }

    assert.equal(clicksBeforeRetry, 1);
    assert.equal(page.followingTab.clickCount, Feed.MAX_SWITCH_ATTEMPTS);
    assert.equal(page.root.dataset.xnfSwitching, undefined);
  });

  test("redirects home to the configured List exactly once", () => {
    const page = createXPage({ cells: tweetRows(["1"]) });
    const { controller } = controllerFor(page, { feedMode: "list", listId: "42" });

    controller.sync();
    controller.sync();

    assert.deepEqual(page.win.location.replaced, ["/i/lists/42"]);
    assert.equal(page.followingTab.clickCount, 0);
  });

  test("stops redirecting if X keeps bouncing the List back to home", () => {
    const page = createXPage();
    const reloads = Array.from({ length: 5 }, () => controllerFor(page, { feedMode: "list", listId: "42" }));

    reloads.forEach(({ controller }) => controller.sync());

    assert.equal(page.win.location.replaced.length, 3);
  });

  test("caps List timelines too", () => {
    const page = createXPage({ pathname: "/i/lists/42", cells: tweetRows(["1", "2", "3", "4"]) });
    const { controller } = controllerFor(page, { tweetLimit: 2 });

    controller.sync();

    assert.deepEqual(page.visibleIds(), ["1", "2"]);
    assert.ok(page.endCard());
    assert.equal(page.followingTab.clickCount, 0);
  });

  for (const pathname of ["/search", "/messages", "/messages/123-456", "/alice/status/123", "/i/web/status/123", "/i/bookmarks", "/notifications", "/settings/account", "/alice"]) {
    test(`leaves ${pathname} completely untouched`, () => {
      const page = createXPage({ pathname, selectedTab: "forYou", cells: tweetRows(["1", "2", "3", "4"]) });
      const { controller } = controllerFor(page, { tweetLimit: 2, feedMode: "list", listId: "42" });

      controller.sync();

      assert.deepEqual(xnfAttributesIn(page.doc), []);
      assert.equal(page.endCard(), null);
      assert.equal(page.followingTab.clickCount, 0);
      assert.deepEqual(page.win.location.replaced, []);
      assert.equal(page.wrapper.style.minHeight, "5000px");
    });
  }

  test("navigating from home to a post removes the end card, clamp and hidden posts", () => {
    const { page, controller } = capReachedPage();

    page.navigate("/alice/status/123");
    controller.sync();

    assert.equal(page.endCard(), null);
    assert.deepEqual(xnfAttributesIn(page.doc), []);
    assert.equal(page.wrapper.style.minHeight, "5000px");
    assert.equal(page.wrapper.style.height, "");
    assert.equal(page.wrapper.style.overflow, "");
  });

  test("with the window off, returning to home after opening a post does not refill the feed", () => {
    const { page, controller, settings } = capReachedPage();
    settings.editionWindowHours = 0;
    controller.sync();
    page.navigate("/alice/status/123");
    controller.sync();

    page.navigate("/home");
    page.setCells(tweetRows(["4", "5", "6", "7"], 3));
    controller.sync();

    assert.deepEqual(page.visibleIds(), []);
    assert.ok(page.endCard());
  });

  test("returning to home after opening a post replays the edition even without storage callbacks", () => {
    const { page, controller } = capReachedPage();
    page.navigate("/alice/status/123");
    controller.sync();

    page.navigate("/home");
    page.setCells(tweetRows(["7", "8", "9", "10"]));
    controller.sync();

    assert.deepEqual(page.replayedIds(), ["1", "2", "3"]);
    assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
  });

  test("opening the composer keeps the capped feed as it is, and closing it picks up again", () => {
    const { page, controller } = capReachedPage();
    const attributesBefore = xnfAttributesIn(page.doc);

    page.navigate("/compose/post");
    controller.sync();
    const whileComposing = { visible: page.visibleIds(), attributes: xnfAttributesIn(page.doc), endCard: page.endCard() };
    page.navigate("/home");
    controller.sync();

    assert.deepEqual(whileComposing.visible, ["1", "2", "3"]);
    assert.deepEqual(whileComposing.attributes, attributesBefore);
    assert.ok(whileComposing.endCard);
    assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    assert.equal(page.replayView(), null);
  });

  test("turning the extension off removes every change", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["1", "2", "3"]) });
    const { controller, settings } = controllerFor(page, { tweetLimit: 1 });
    controller.sync();
    page.switchToFollowing();
    controller.sync();

    settings.enabled = false;
    controller.sync();

    assert.deepEqual(xnfAttributesIn(page.doc), []);
    assert.equal(page.endCard(), null);
    assert.equal(page.wrapper.style.minHeight, "5000px");
  });
});

describe("feed controller editions", () => {
  /* What outlives a tab: the saved editions, the settings, and the time. */
  function createProfile(settings = {}) {
    const profile = {
      settings: { ...State.DEFAULT_SETTINGS, ...settings },
      editions: {},
      saveCount: 0,
      now: NOW,
      openTab(pageOptions) {
        const page = createXPage(pageOptions);
        const controller = Feed.createFeedController({
          doc: page.doc,
          win: page.win,
          getSettings: () => profile.settings,
          getEditions: () => profile.editions,
          saveEdition(feedKey, edition) {
            profile.saveCount += 1;
            profile.editions[feedKey] = structuredClone(edition);
          },
          clearEdition(feedKey) {
            delete profile.editions[feedKey];
          },
          nowMs: () => profile.now,
        });
        controller.sync();
        return { page, controller };
      },
    };
    return profile;
  }

  const firstTen = numberedIds(1, 10);
  const oldPosts = () => tweetRows(numberedIds(1, 12));
  const newPosts = () => tweetRows(numberedIds(101, 115));

  function withSavedEdition(settings, feedKey = "home") {
    const profile = createProfile(settings);
    profile.editions[feedKey] = savedEdition(feedKey, firstTen);
    return profile;
  }

  test("saves the edition once the feed is read and counts down to the next one", () => {
    const profile = createProfile();

    const { page } = profile.openTab({ cells: oldPosts() });

    const { home } = profile.editions;
    assert.equal(home.version, Edition.EDITION_SCHEMA_VERSION);
    assert.equal(home.feedKey, "home");
    assert.equal(home.createdAt, NOW);
    assert.deepEqual(postIds(home), firstTen);
    assert.equal(home.posts[0].text, "Post 1");
    assert.equal(home.posts[0].url, "/alice/status/1");
    assert.match(page.windowLine().textContent, /^Next edition in 5h \(at .+\)$/);
    assert.equal(page.windowLine().hidden, false);
    assert.equal(page.refreshButton().hidden, true);
  });

  test("stays on X's own timeline until the reader leaves, even once the edition is full", () => {
    const { page, controller } = createProfile().openTab({ cells: oldPosts() });

    controller.sync();

    assert.equal(page.replayView(), null);
    assert.deepEqual(page.visibleIds(), firstTen);
  });

  test("a reload inside the window shows the same posts even when X serves new ones", () => {
    const profile = createProfile();
    profile.openTab({ cells: oldPosts() });
    profile.now += 4 * HOUR_MS + 59 * MINUTE_MS;

    const { page } = profile.openTab({ cells: newPosts() });

    assert.deepEqual(page.replayedIds(), firstTen);
    assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
    assert.deepEqual(page.blockedIds(), []);
    assert.equal(page.wrapper.dataset.xnfClamped, undefined);
    assert.match(page.endCard().textContent, /You've read all 10 posts in this edition\./);
    assert.match(page.windowLine().textContent, /^Next edition in 1m/);
    assert.equal(page.refreshButton().hidden, true);
    assert.deepEqual(postIds(profile.editions.home), firstTen);
  });

  test("the saved posts and end card sit after the timeline, outside the virtualized cell list", () => {
    const { page } = withSavedEdition().openTab({ cells: newPosts() });

    assert.equal(page.timeline.nextSibling, page.replayView());
    assert.equal(page.replayView().nextSibling, page.endCard());
    assert.equal(page.wrapper.querySelector("#xnf-edition-view"), null);
  });

  test("moves the saved posts next to the timeline when X mounts it late", () => {
    const { page, controller } = withSavedEdition().openTab({ cells: newPosts() });
    page.timeline.remove();
    controller.sync();
    const hiddenBeforeMount = page.section.dataset.xnfReplayHidden;

    page.section.appendChild(page.timeline);
    controller.sync();

    assert.equal(hiddenBeforeMount, "true");
    assert.equal(page.section.dataset.xnfReplayHidden, undefined);
    assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
    assert.equal(page.timeline.nextSibling, page.replayView());
    assert.deepEqual(page.replayedIds(), firstTen);
  });

  for (const [mode, openTab] of [
    ["live", () => createProfile().openTab({ cells: oldPosts() })],
    ["replayed", () => withSavedEdition().openTab({ cells: newPosts() })],
    ["topped-up", () => withSavedEdition({ tweetLimit: 15 }).openTab({ cells: newPosts() })],
  ]) {
    test(`syncing a ${mode} edition again writes nothing to the page`, () => {
      const { controller } = openTab();
      const writesBefore = domWrites;

      controller.sync();

      assert.equal(domWrites, writesBefore);
    });
  }

  test("a reload after the window ends starts a new edition", () => {
    const profile = withSavedEdition();
    profile.now += 5 * HOUR_MS;

    const { page } = profile.openTab({ cells: newPosts() });

    assert.equal(page.replayView(), null);
    assert.deepEqual(page.visibleIds(), numberedIds(101, 110));
    assert.deepEqual(postIds(profile.editions.home), numberedIds(101, 110));
    assert.equal(profile.editions.home.createdAt, profile.now);
  });

  test("a new edition's clock starts with its first post, not with the page", () => {
    const profile = createProfile();
    const { page, controller } = profile.openTab({ cells: [loaderCell(0)] });
    profile.now += 2 * MINUTE_MS;

    page.setCells(oldPosts());
    controller.sync();

    assert.equal(profile.editions.home.createdAt, NOW + 2 * MINUTE_MS);
  });

  test("a reload before the edition is full tops it up without restarting the clock", () => {
    const profile = createProfile();
    profile.openTab({ cells: tweetRows(numberedIds(1, 4)) });
    profile.now += HOUR_MS;

    const { page } = profile.openTab({ cells: tweetRows([...numberedIds(101, 108), ...numberedIds(1, 4)]) });

    assert.deepEqual(postIds(profile.editions.home), [...numberedIds(1, 4), ...numberedIds(101, 106)]);
    assert.equal(profile.editions.home.createdAt, NOW);
    assert.deepEqual(page.blockedIds(), ["107", "108"]);
    assert.match(page.windowLine().textContent, /^Next edition in 4h/);
  });

  describe("topping up a half-read edition", () => {
    const firstFive = numberedIds(1, 5);
    const twentyNew = numberedIds(101, 120);

    function reopenHalfRead(cells) {
      const profile = createProfile();
      profile.openTab({ cells: tweetRows(firstFive) });
      profile.now += HOUR_MS;
      return { profile, ...profile.openTab({ cells }) };
    }

    test("shows the saved posts above X's timeline when newer ones pushed them off it", () => {
      const { profile, page } = reopenHalfRead(tweetRows(twentyNew));

      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 105));
      assert.equal(page.replayView().dataset.xnfPartial, "true");
      assert.equal(page.replayView().nextSibling, page.timeline);
      assert.equal(page.timeline.dataset.xnfReplayHidden, undefined);
      assert.equal(page.timeline.nextSibling, page.endCard());
      assert.match(page.endCard().textContent, /You've read all 10 posts in this edition\./);
      assert.equal(page.bannerText(), "Saved earlier in this edition · 5 more below");
      assert.deepEqual(postIds(profile.editions.home), [...firstFive, ...numberedIds(101, 105)]);
      assert.equal(profile.editions.home.createdAt, NOW);
    });

    test("the next reload replays all of it", () => {
      const { profile } = reopenHalfRead(tweetRows(twentyNew));

      const { page } = profile.openTab({ cells: tweetRows(numberedIds(201, 215)) });

      assert.deepEqual(page.replayedIds(), [...firstFive, ...numberedIds(101, 105)]);
      assert.equal(page.replayView().dataset.xnfPartial, undefined);
      assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
    });

    test("never shows a saved post twice, nor makes room for its hidden original", () => {
      const { page } = reopenHalfRead(tweetRows([...numberedIds(101, 108), "3", "4", "5"]));

      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 105));
      assert.equal(page.wrapper.style.height, "500px");
    });

    test("fills up with the posts X adds later", () => {
      const { profile, page, controller } = reopenHalfRead([...tweetRows(["101", "102"]), loaderCell(2)]);
      const halfway = { visible: page.visibleIds(), endCard: page.endCard() };

      page.setCells(tweetRows(numberedIds(101, 112)));
      controller.sync();

      assert.deepEqual(halfway, { visible: ["101", "102", undefined], endCard: null });
      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 105));
      assert.equal(profile.editions.home.posts.length, 10);
    });

    test("keeps the saved copies in place when X mounts the originals further down", () => {
      const { page, controller } = reopenHalfRead(tweetRows(twentyNew));

      page.setCells(tweetRows([...twentyNew, ...firstFive]));
      controller.sync();
      page.setCells(tweetRows(numberedIds(103, 110), 2));
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), ["103", "104", "105"]);
    });

    test("hands over to X's timeline once it leads with the saved posts", () => {
      const { page, controller } = reopenHalfRead([loaderCell(0)]);
      const shownWhileLoading = page.replayedIds();

      page.setCells(oldPosts());
      controller.sync();

      assert.deepEqual(shownWhileLoading, firstFive);
      assert.equal(page.replayView(), null);
      assert.deepEqual(page.visibleIds(), firstTen);
    });

    test("stays on X's timeline when it still starts with the saved posts, however few are mounted", () => {
      const { page, controller } = reopenHalfRead(tweetRows(["1", "2", "3"]));
      const viewAtFirst = page.replayView();

      page.setCells(tweetRows(numberedIds(3, 8), 2));
      controller.sync();

      assert.equal(viewAtFirst, null);
      assert.equal(page.replayView(), null);
      assert.deepEqual(page.visibleIds(), numberedIds(3, 8));
    });

    test("stays on X's timeline when the reader opens a post mid-way and comes back", () => {
      const { page, controller } = createProfile().openTab({ cells: tweetRows(numberedIds(1, 7)) });
      page.navigate("/alice/status/6");
      controller.sync();

      page.navigate("/home");
      page.setCells(tweetRows(numberedIds(5, 9), 4));
      controller.sync();

      assert.equal(page.replayView(), null);
      assert.deepEqual(page.visibleIds(), numberedIds(5, 9));
    });

    test("brings the saved posts back when X puts newer ones on top in the meantime", () => {
      const { page, controller } = createProfile().openTab({ cells: tweetRows(firstFive) });
      page.navigate("/alice/status/3");
      controller.sync();

      page.navigate("/home");
      page.setCells(tweetRows(twentyNew));
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 105));
    });

    test("leaves no gap above the end card when newer posts push the saved ones off mid-read", () => {
      const { page, controller } = reopenHalfRead(tweetRows(numberedIds(1, 8)));

      page.setCells(tweetRows(twentyNew));
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstFive);
      assert.deepEqual(page.visibleIds(), ["101", "102"]);
      assert.equal(page.wrapper.style.height, "200px");
    });

    test("stays on X's timeline when the reader comes to it from a List", () => {
      const profile = createProfile();
      profile.editions.home = savedEdition("home", firstFive);
      const { page, controller } = profile.openTab({ pathname: "/i/lists/42", cells: tweetRows(["51", "52"]) });

      page.navigate("/home");
      page.setCells(tweetRows(["1", "2", "3"]));
      controller.sync();

      assert.equal(page.replayView(), null);
      assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    });

    test("raising the limit on a full edition adds new posts below the saved ones", () => {
      const profile = withSavedEdition();
      const { page, controller } = profile.openTab({ cells: newPosts() });

      profile.settings.tweetLimit = 15;
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstTen);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 105));
      assert.equal(page.replayView().nextSibling, page.timeline);
      assert.equal(page.wrapper.style.height, "500px");
    });
  });

  describe("when X replaces its timeline in place", () => {
    test("a full edition switches to its saved posts instead of going blank", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: oldPosts() });

      page.setCells(newPosts());
      controller.sync();
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstTen);
      assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
      assert.equal(page.replayView().nextSibling, page.endCard());
      assert.equal(page.wrapper.dataset.xnfClamped, undefined);
      assert.deepEqual(page.blockedIds(), []);
      assert.deepEqual(postIds(profile.editions.home), firstTen);
    });

    test("a topped-up edition switches to all of its saved posts", () => {
      const profile = withSavedEdition({ tweetLimit: 15 });
      const { page, controller } = profile.openTab({ cells: newPosts() });

      page.setCells(tweetRows(numberedIds(201, 215)));
      controller.sync();

      assert.deepEqual(page.replayedIds(), [...firstTen, ...numberedIds(101, 105)]);
      assert.equal(page.replayView().dataset.xnfPartial, undefined);
      assert.equal(page.timeline.nextSibling, page.replayView());
    });

    test("a timeline that is only loading keeps the live edition", () => {
      const { page, controller } = createProfile().openTab({ cells: oldPosts() });

      page.setCells([loaderCell(0)]);
      controller.sync();

      assert.equal(page.replayView(), null);
    });
  });

  test("opening a post and coming back shows the saved edition", () => {
    const profile = createProfile();
    const { page, controller } = profile.openTab({ cells: oldPosts() });
    page.navigate("/alice/status/3");
    controller.sync();

    page.navigate("/home");
    page.setCells(newPosts());
    controller.sync();

    assert.deepEqual(page.replayedIds(), firstTen);
    assert.deepEqual(page.blockedIds(), []);
  });

  for (const [mode, openTab] of [
    ["live", (profile) => profile.openTab({ cells: oldPosts() })],
    ["replayed", (profile) => profile.openTab({ cells: oldPosts() }) && profile.openTab({ cells: newPosts() })],
  ]) {
    describe(`when the window ends while a ${mode} edition is open`, () => {
      function expireOnScreen() {
        const profile = createProfile();
        const tab = openTab(profile);
        const readingBefore = [tab.page.visibleIds(), tab.page.replayedIds()];
        profile.now += 5 * HOUR_MS;
        tab.controller.sync();
        return { profile, ...tab, readingBefore };
      }

      test("keeps the posts on screen and offers the new edition", () => {
        const { profile, page, readingBefore } = expireOnScreen();

        assert.deepEqual([page.visibleIds(), page.replayedIds()], readingBefore);
        assert.equal(page.windowLine().textContent, "A new edition is ready.");
        assert.equal(page.refreshButton().hidden, false);
        assert.equal(page.refreshButton().hasAttribute("hidden"), false);
        assert.deepEqual(postIds(profile.editions.home), firstTen);
      });

      test("loading it clears the old edition and reloads without capturing the old timeline", () => {
        const { profile, page, controller, readingBefore } = expireOnScreen();
        let reloads = 0;
        page.win.location.reload = () => {
          reloads += 1;
        };

        page.refreshButton().click();
        controller.sync();

        assert.equal(reloads, 1);
        assert.deepEqual(profile.editions, {});
        assert.deepEqual([page.visibleIds(), page.replayedIds()], readingBefore);
      });

      test("loading it starts over in place when the page cannot reload", () => {
        const { profile, page } = expireOnScreen();
        page.setCells(newPosts());

        page.refreshButton().click();

        assert.equal(page.replayView(), null);
        assert.deepEqual(page.visibleIds(), numberedIds(101, 110));
        assert.deepEqual(postIds(profile.editions.home), numberedIds(101, 110));
        assert.equal(profile.editions.home.createdAt, profile.now);
        assert.equal(page.refreshButton().hidden, true);
      });
    });
  }

  test("loading the new edition keeps one another tab already started", () => {
    const profile = createProfile();
    const { page, controller } = profile.openTab({ cells: oldPosts() });
    profile.now += 5 * HOUR_MS;
    profile.openTab({ cells: newPosts() });
    controller.sync();
    const readingBefore = page.visibleIds();

    page.refreshButton().click();

    assert.deepEqual(readingBefore, firstTen);
    assert.deepEqual(postIds(profile.editions.home), numberedIds(101, 110));
    assert.deepEqual(page.replayedIds(), numberedIds(101, 110));
  });

  describe("while the reader types a setting in the popup", () => {
    test("a window passing through a smaller number keeps the edition", () => {
      const profile = withSavedEdition();
      profile.now += 2 * HOUR_MS;
      const { page, controller } = profile.openTab({ cells: newPosts() });

      profile.settings.editionWindowHours = 1;
      controller.sync();
      const messageWhileTyping = page.windowLine().textContent;
      profile.settings.editionWindowHours = 12;
      controller.sync();

      assert.equal(messageWhileTyping, "A new edition is ready.");
      assert.match(page.windowLine().textContent, /^Next edition in 10h/);
      assert.equal(page.refreshButton().hidden, true);
      assert.deepEqual(page.replayedIds(), firstTen);
      assert.deepEqual(profile.editions.home, savedEdition("home", firstTen));
    });

    test("a window passing through a smaller number does not restart a half-read edition", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: tweetRows(numberedIds(1, 4)) });
      profile.now += 2 * HOUR_MS;

      profile.settings.editionWindowHours = 1;
      page.setCells(tweetRows(numberedIds(1, 6)));
      controller.sync();
      profile.settings.editionWindowHours = 12;
      controller.sync();

      assert.equal(profile.editions.home.createdAt, NOW);
      assert.deepEqual(postIds(profile.editions.home), numberedIds(1, 6));
    });

    test("a post limit passing through a smaller number keeps every saved post", () => {
      const profile = withSavedEdition();
      const { page, controller } = profile.openTab({ cells: newPosts() });

      profile.settings.tweetLimit = 1;
      controller.sync();
      const shownWhileTyping = page.replayedIds();
      const savedWhileTyping = postIds(profile.editions.home);
      profile.settings.tweetLimit = 15;
      controller.sync();

      assert.deepEqual(shownWhileTyping, ["1"]);
      assert.deepEqual(savedWhileTyping, firstTen);
      assert.deepEqual(postIds(profile.editions.home), [...firstTen, ...numberedIds(101, 105)]);
      assert.equal(profile.editions.home.createdAt, NOW);
    });

    test("a post saved while the limit is lowered does not drop the others", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: oldPosts() });
      const expandedFirstPost = tweetCell("1", 0);
      expandedFirstPost.querySelector('[data-testid="tweetText"]').textContent = "Post 1, in full";

      profile.settings.tweetLimit = 1;
      page.setCells([expandedFirstPost]);
      controller.sync();

      assert.equal(profile.editions.home.posts[0].text, "Post 1, in full");
      assert.deepEqual(postIds(profile.editions.home), firstTen);
    });

    test("a live edition comes back whole after its limit is lowered and raised", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: oldPosts() });

      profile.settings.tweetLimit = 1;
      controller.sync();
      const visibleWhileTyping = page.visibleIds();
      profile.settings.tweetLimit = 10;
      controller.sync();

      assert.deepEqual(visibleWhileTyping, ["1"]);
      assert.deepEqual(page.visibleIds(), firstTen);
      assert.equal(page.wrapper.style.height, "1000px");
      assert.deepEqual(postIds(profile.editions.home), firstTen);
    });

    test("raising the limit and putting it back returns to the saved posts", () => {
      const profile = withSavedEdition();
      const { page, controller } = profile.openTab({ cells: newPosts() });
      profile.settings.tweetLimit = 15;
      controller.sync();

      profile.settings.tweetLimit = 10;
      controller.sync();

      assert.deepEqual(page.replayedIds(), firstTen);
      assert.deepEqual(page.blockedIds(), []);
      assert.equal(page.wrapper.dataset.xnfClamped, undefined);
    });
  });

  describe("with the window set to 0", () => {
    test("caps each visit without saving or replaying anything", () => {
      const profile = withSavedEdition({ editionWindowHours: 0 });

      const { page } = profile.openTab({ cells: newPosts() });

      assert.equal(page.replayView(), null);
      assert.equal(page.timeline.dataset.xnfReplayHidden, undefined);
      assert.deepEqual(page.visibleIds(), numberedIds(101, 110));
      assert.equal(page.windowLine().hidden, true);
      assert.equal(page.refreshButton().hidden, true);
      assert.equal(profile.saveCount, 0);
      assert.deepEqual(postIds(profile.editions.home), firstTen);
    });

    test("turning the lock off swaps the saved posts for X's timeline, and back", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: oldPosts() });
      page.navigate("/alice/status/3");
      controller.sync();
      page.navigate("/home");
      page.setCells(newPosts());
      controller.sync();

      profile.settings.editionWindowHours = 0;
      controller.sync();
      const unlocked = { view: page.replayView(), visible: page.visibleIds(), height: page.wrapper.style.height };
      profile.settings.editionWindowHours = 5;
      controller.sync();

      assert.deepEqual(unlocked, { view: null, visible: numberedIds(101, 110), height: "1000px" });
      assert.deepEqual(page.replayedIds(), firstTen);
    });
  });

  test("Following and each List keep separate editions", () => {
    const profile = createProfile({ tweetLimit: 2 });
    profile.openTab({ cells: tweetRows(["1", "2", "3"]) });
    profile.openTab({ pathname: "/i/lists/42", cells: tweetRows(["11", "12", "13"]) });

    const home = profile.openTab({ cells: newPosts() });
    const list = profile.openTab({ pathname: "/i/lists/42", cells: newPosts() });
    const otherList = profile.openTab({ pathname: "/i/lists/7", cells: newPosts() });

    assert.deepEqual(home.page.replayedIds(), ["1", "2"]);
    assert.deepEqual(list.page.replayedIds(), ["11", "12"]);
    assert.deepEqual(otherList.page.visibleIds(), ["101", "102"]);
    assert.deepEqual(Object.keys(profile.editions).sort(), ["home", "list:42", "list:7"]);
  });

  test("moving between feeds in one tab swaps editions", () => {
    const profile = withSavedEdition();
    profile.editions["list:42"] = savedEdition("list:42", numberedIds(51, 60));
    const { page, controller } = profile.openTab({ cells: newPosts() });

    page.navigate("/i/lists/42");
    controller.sync();

    assert.deepEqual(page.replayedIds(), numberedIds(51, 60));
  });

  describe("with a List pinned to the home page", () => {
    const pinnedTab = (props, ...content) => h("div", { role: "tab", "aria-selected": "false", ...props }, ...content);

    for (const [name, tab, feedKey] of [
      ["linked to its List", pinnedTab({ href: "/i/lists/42" }, "Tech"), "list:42"],
      ["wrapping a link to its List", pinnedTab({}, h("a", { href: "https://x.com/i/lists/42" }, "Tech")), "list:42"],
      ["known only by its label", pinnedTab({}, " Tech  News "), "home:tab:tech-news"],
    ]) {
      test(`a tab ${name} has its own edition, ${feedKey}`, () => {
        const profile = createProfile({ tweetLimit: 2 });
        const { page, controller } = profile.openTab({ cells: tweetRows(["1"]) });
        page.pinTab(tab);

        page.selectTab(tab);
        page.setCells(tweetRows(["51", "52", "53"]));
        controller.sync();

        assert.deepEqual(postIds(profile.editions.home), ["1"]);
        assert.deepEqual(postIds(profile.editions[feedKey]), ["51", "52"]);
        assert.deepEqual(page.visibleIds(), ["51", "52"]);
        assert.equal(page.forYouTab.dataset.xnfForYou, "true");
        assert.equal(page.followingTab.clickCount, 0);
      });
    }

    test("posts left over from the previous tab are saved to neither edition", () => {
      const profile = createProfile({ tweetLimit: 3 });
      const { page, controller } = profile.openTab({ cells: tweetRows(["1"]) });
      const tab = page.pinTab(pinnedTab({}, "Tech"));
      // The tab flips immediately, while the old cells are still briefly in the DOM.
      page.selectTab(tab);
      controller.sync();
      page.setCells(tweetRows(["51", "52"]));
      controller.sync();

      page.selectTab(page.followingTab);
      controller.sync();
      page.setCells(tweetRows(["1", "2", "3"]));
      controller.sync();

      assert.deepEqual(postIds(profile.editions["home:tab:tech"]), ["51", "52"]);
      assert.deepEqual(postIds(profile.editions.home), ["1", "2", "3"]);
    });

    test("switching between Following and the List swaps their saved posts", () => {
      const profile = withSavedEdition();
      profile.editions["list:42"] = savedEdition("list:42", numberedIds(51, 60));
      const { page, controller } = profile.openTab({ cells: newPosts() });
      const tab = page.pinTab(pinnedTab({ href: "/i/lists/42" }, "Tech"));

      page.selectTab(tab);
      controller.sync();
      const onList = page.replayedIds();
      page.selectTab(page.followingTab);
      controller.sync();

      assert.deepEqual(onList, numberedIds(51, 60));
      assert.deepEqual(page.replayedIds(), firstTen);
    });
  });

  for (const [pathname, feedKey] of [["/home", "home"], ["/i/lists/42", "list:42"]]) {
    for (const composerPath of ["/compose/post", "/compose/post/media"]) {
      test(`opening ${composerPath} over ${pathname} keeps the replayed edition in place`, () => {
        const { page, controller } = withSavedEdition({}, feedKey).openTab({ pathname, cells: newPosts() });
        const view = page.replayView();
        const writesBefore = domWrites;

        page.navigate(composerPath);
        controller.sync();

        assert.equal(domWrites, writesBefore);
        assert.equal(page.replayView(), view);
        assert.deepEqual(page.replayedIds(), firstTen);
        assert.equal(page.timeline.dataset.xnfReplayHidden, "true");
      });
    }
  }

  for (const pathname of ["/search", "/messages", "/alice/status/123"]) {
    test(`leaving a replayed edition for ${pathname} restores the page`, () => {
      const { page, controller } = withSavedEdition().openTab({ cells: newPosts() });

      page.navigate(pathname);
      controller.sync();

      assert.equal(page.replayView(), null);
      assert.equal(page.endCard(), null);
      assert.deepEqual(xnfAttributesIn(page.doc), []);
    });
  }

  test("turning the extension off removes a replayed edition but keeps it saved", () => {
    const profile = withSavedEdition();
    const { page, controller } = profile.openTab({ cells: newPosts() });

    profile.settings.enabled = false;
    controller.sync();

    assert.equal(page.replayView(), null);
    assert.equal(page.endCard(), null);
    assert.deepEqual(xnfAttributesIn(page.doc), []);
    assert.deepEqual(postIds(profile.editions.home), firstTen);
  });

  describe("on the For You tab", () => {
    test("never saves For You posts into the Following edition", () => {
      const profile = createProfile({ tweetLimit: 3 });
      const { page, controller } = profile.openTab({ selectedTab: "forYou", cells: tweetRows(["901", "902"]) });
      page.setCells(tweetRows(["901", "902", "903"]));
      controller.sync();

      page.switchToFollowing();
      controller.sync();
      const savedFromLeftovers = { ...profile.editions };
      page.setCells(oldPosts());
      controller.sync();

      assert.deepEqual(savedFromLeftovers, {});
      assert.deepEqual(postIds(profile.editions.home), ["1", "2", "3"]);
    });

    test("switches to Following before showing the saved edition", () => {
      const { page, controller } = withSavedEdition().openTab({
        selectedTab: "forYou",
        cells: tweetRows(["901", "902"]),
      });
      const viewWhileSwitching = page.replayView();

      page.switchToFollowing();
      controller.sync();

      assert.equal(page.followingTab.clickCount, 1);
      assert.equal(viewWhileSwitching, null);
      assert.equal(page.forYouTab.dataset.xnfForYou, "true");
      assert.deepEqual(page.replayedIds(), firstTen);
    });

    function exhaustSwitchAttempts({ page, controller }) {
      for (let attempt = 0; attempt < Feed.MAX_SWITCH_ATTEMPTS; attempt += 1) {
        page.win.now += Feed.SWITCH_RETRY_MS;
        controller.sync();
      }
    }

    test("caps For You without saving it when X refuses to switch, then gives Following a full budget", () => {
      const profile = createProfile({ tweetLimit: 2 });
      profile.editions.home = savedEdition("home", ["1"]);
      const tab = profile.openTab({ selectedTab: "forYou", cells: tweetRows(["901", "902", "903"]) });
      exhaustSwitchAttempts(tab);
      const { page, controller } = tab;
      page.setCells(tweetRows(["903", "904", "905"], 2));
      controller.sync();
      const stuck = { visible: page.visibleIds(), saved: postIds(profile.editions.home) };

      page.switchToFollowing();
      page.setCells(oldPosts());
      controller.sync();

      assert.deepEqual(stuck, { visible: [], saved: ["1"] });
      assert.deepEqual(page.visibleIds(), ["1", "2"]);
      assert.deepEqual(postIds(profile.editions.home), ["1", "2"]);
    });

    test("with the window off, For You posts shown while stuck do not count against Following", () => {
      const profile = createProfile({ tweetLimit: 2, editionWindowHours: 0 });
      const tab = profile.openTab({ selectedTab: "forYou", cells: tweetRows(["901", "902", "903"]) });
      exhaustSwitchAttempts(tab);

      tab.page.switchToFollowing();
      tab.page.setCells(oldPosts());
      tab.controller.sync();

      assert.deepEqual(tab.page.visibleIds(), ["1", "2"]);
    });

    test("still replays a full edition when X refuses to switch", () => {
      const tab = withSavedEdition().openTab({ selectedTab: "forYou", cells: tweetRows(["901", "902"]) });

      exhaustSwitchAttempts(tab);

      assert.deepEqual(tab.page.replayedIds(), firstTen);
    });
  });

  describe("snapshots", () => {
    function cellWithAvatar(id, src) {
      const cell = tweetCell(id, 0);
      const avatar = h("div", { "data-testid": "Tweet-User-Avatar" }, ...(src ? [h("img", { src })] : []));
      cell.querySelector("article").appendChild(avatar);
      return cell;
    }
    const avatarUrl = "https://pbs.twimg.com/profile_images/alice.jpg";

    test("fill in details X loads later and keep them if they disappear", () => {
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: [cellWithAvatar("1", null)] });
      const avatarAtFirst = profile.editions.home.posts[0].avatarUrl;

      page.setCells([cellWithAvatar("1", avatarUrl)]);
      controller.sync();
      page.setCells([cellWithAvatar("1", null)]);
      controller.sync();

      assert.equal(avatarAtFirst, "");
      assert.equal(profile.editions.home.posts[0].avatarUrl, avatarUrl);
      assert.equal(profile.saveCount, 2);
    });

    test("fill in a saved copy from its original hidden further down X's timeline", () => {
      const profile = createProfile();
      profile.editions.home = savedEdition("home", ["1", "2"]);
      const original = cellWithAvatar("1", avatarUrl);
      original.style.transform = "translateY(100px)";

      const { page } = profile.openTab({ cells: [tweetCell("101", 0), original] });

      assert.equal(original.dataset.xnfBlocked, "true");
      assert.equal(profile.editions.home.posts[0].avatarUrl, avatarUrl);
      assert.equal(page.replayView().querySelector("img.xnf-post__avatar").getAttribute("src"), avatarUrl);
    });

    test("fill in a link card once X has loaded its headline", () => {
      const cellWithCard = (...lines) => {
        const cell = tweetCell("1", 0);
        const link = h("a", { href: "https://t.co/abc" }, ...lines.map((line) => h("span", {}, line)));
        cell.querySelector("article").appendChild(h("div", { "data-testid": "card.wrapper" }, link));
        return cell;
      };
      const profile = createProfile();
      const { page, controller } = profile.openTab({ cells: [cellWithCard("example.com")] });
      const cardAtFirst = profile.editions.home.posts[0].card;

      page.setCells([cellWithCard("example.com", "A headline")]);
      controller.sync();
      page.setCells([cellWithCard("example.com")]);
      controller.sync();

      assert.deepEqual(cardAtFirst, { url: "https://t.co/abc", title: "", domain: "example.com" });
      assert.deepEqual(profile.editions.home.posts[0].card, { ...cardAtFirst, title: "A headline" });
      assert.equal(profile.saveCount, 2);
    });

    test("are saved only when they change, including after a reload", () => {
      const profile = createProfile();
      const halfRead = () => tweetRows(["1", "2"]);
      const { controller } = profile.openTab({ cells: halfRead() });

      controller.sync();
      profile.now += MINUTE_MS;
      controller.sync();
      profile.openTab({ cells: halfRead() });

      assert.equal(profile.saveCount, 1);
    });

    test("survive a late echo of an earlier save without being written again", () => {
      const profile = createProfile({ tweetLimit: 2 });
      const { page, controller } = profile.openTab({ cells: tweetRows(["1", "2", "3"]) });
      profile.editions.home = savedEdition("home", ["1"]);

      page.setCells(tweetRows(["3", "4"], 2));
      controller.sync();

      assert.deepEqual(page.replayedIds(), ["1", "2"]);
      assert.equal(profile.saveCount, 1);
    });
  });

  test("a half-read edition that expired never overwrites the one another tab started", () => {
    const profile = createProfile();
    const { page, controller } = profile.openTab({ cells: tweetRows(["1", "2"]) });
    profile.now += 5 * HOUR_MS;
    profile.openTab({ cells: newPosts() });

    page.setCells(tweetRows(["1", "2", "3"]));
    controller.sync();

    assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    assert.deepEqual(postIds(profile.editions.home), numberedIds(101, 110));
  });

  test("a half-read edition takes in the posts another tab saved to it", () => {
    const profile = createProfile({ tweetLimit: 4 });
    const { page, controller } = profile.openTab({ cells: tweetRows(["1", "2"]) });
    profile.editions.home = savedEdition("home", ["1", "2", "9"]);

    page.setCells(tweetRows(["1", "2", "3", "4"]));
    controller.sync();

    assert.deepEqual(page.visibleIds(), ["1", "2", "3"]);
    assert.deepEqual(postIds(profile.editions.home), ["1", "2", "9", "3"]);
  });
});

describe("content.js", () => {
  function startContent(stored = {}, pageOptions = {}, chromeApi = fakeChrome) {
    Object.assign(fakeChrome.data, stored);
    const page = createXPage(pageOptions);
    const content = initContent({ chromeApi, win: page.win, doc: page.doc });
    return { page, content };
  }

  test("mirrors stored settings onto <html> once loaded", async () => {
    const { page, content } = startContent({ enabled: false, hideTrending: false });

    await content.ready;

    assert.equal(page.root.dataset.xnfEnabled, "off");
    assert.equal(page.root.dataset.xnfHideTrending, "off");
  });

  test("syncs the feed as soon as settings load", async () => {
    const { page, content } = startContent({ feedMode: "list", listId: "42" });

    await content.ready;

    assert.deepEqual(page.win.location.replaced, ["/i/lists/42"]);
  });

  test("applies live sync changes and re-syncs the feed", async () => {
    const { page, content } = startContent({}, { cells: tweetRows(["1", "2", "3"]) });
    await content.ready;

    fakeChrome.emitChange({ tweetLimit: { newValue: 2 }, hideTrending: { newValue: false } }, "sync");

    assert.equal(content.getSettings().tweetLimit, 2);
    assert.equal(page.root.dataset.xnfHideTrending, "off");
    assert.deepEqual(page.blockedIds(), ["3"]);
  });

  test("ignores changes from other storage areas", async () => {
    const { page, content } = startContent();
    await content.ready;

    fakeChrome.emitChange({ enabled: { newValue: false } }, "local");

    assert.equal(content.getSettings().enabled, true);
    assert.equal(page.root.dataset.xnfEnabled, "on");
  });

  test("changes made while the initial load is in flight win over the loaded snapshot", async () => {
    fakeChrome.holdGets();
    const { page, content } = startContent({ enabled: true });

    fakeChrome.emitChange({ enabled: { newValue: false } }, "sync");
    fakeChrome.releaseGets();
    await content.ready;

    assert.equal(content.getSettings().enabled, false);
    assert.equal(page.root.dataset.xnfEnabled, "off");
  });

  test("coalesces bursts of DOM mutations into one sync per frame", async () => {
    const { page, content } = startContent({ tweetLimit: 2 });
    await content.ready;
    const [observer] = page.win.observers;
    page.setCells(tweetRows(["1", "2", "3"]));

    observer.callback([]);
    observer.callback([]);
    observer.callback([]);
    const pendingFrames = page.win.frames.size;
    const blockedBeforeFrame = page.blockedIds();
    page.win.flushFrames();

    assert.equal(observer.observing, true);
    assert.equal(pendingFrames, 1);
    assert.deepEqual(blockedBeforeFrame, []);
    assert.deepEqual(page.blockedIds(), ["3"]);
  });

  test("re-syncs on SPA navigation events", async () => {
    const { page, content } = startContent({ tweetLimit: 2 }, { cells: tweetRows(["1", "2", "3"]) });
    await content.ready;
    const popstate = page.win.listeners.find((entry) => entry.type === "popstate");

    page.navigate("/search");
    popstate.listener();
    page.win.flushFrames();

    assert.equal(page.endCard(), null);
    assert.deepEqual(page.blockedIds(), []);
  });

  test("dispose disconnects observers and listeners and undoes page changes", async () => {
    const { page, content } = startContent({ tweetLimit: 2 }, { cells: tweetRows(["1", "2", "3"]) });
    await content.ready;

    content.dispose();
    fakeChrome.emitChange({ enabled: { newValue: false } }, "sync");

    assert.equal(page.win.observers[0].observing, false);
    assert.deepEqual(page.win.listeners, []);
    assert.equal(fakeChrome.listenerCount(), 0);
    assert.equal(content.getSettings().enabled, true);
    assert.equal(page.endCard(), null);
    assert.deepEqual(page.blockedIds(), []);
  });

  describe("while storage is loading", () => {
    for (const pathname of ["/home", "/i/lists/42"]) {
      test(`masks ${pathname} from the first moment, then shows the saved edition`, async () => {
        Object.assign(fakeChrome.localData, editionItems(savedEdition("home", ["1"], Date.now()), savedEdition("list:42", ["1"], Date.now())));
        fakeChrome.holdGets();
        const { page, content } = startContent({ tweetLimit: 1 }, { pathname, cells: tweetRows(["101", "102"]) });
        const maskAtStart = page.root.dataset.xnfLoading;

        fakeChrome.releaseGets();
        await content.ready;

        assert.equal(maskAtStart, "true");
        assert.equal(page.root.dataset.xnfLoading, undefined);
        assert.equal(page.win.timeouts.size, 0);
        assert.deepEqual(page.replayedIds(), ["1"]);
      });
    }

    for (const pathname of ["/search", "/messages", "/alice/status/123", "/compose/post"]) {
      test(`never masks ${pathname}`, () => {
        fakeChrome.holdGets();

        const { page } = startContent({}, { pathname });

        assert.equal(page.root.dataset.xnfLoading, undefined);
        assert.equal(page.win.timeouts.size, 0);
      });
    }

    test("lifts the mask after 1.5 seconds if storage never answers", () => {
      fakeChrome.holdGets();
      const { page } = startContent();
      const [fallback] = page.win.timeouts.values();

      fallback.callback();

      assert.equal(fallback.delay, 1500);
      assert.equal(page.root.dataset.xnfLoading, undefined);
    });

    test("dispose lifts the mask and cancels its fallback", () => {
      fakeChrome.holdGets();
      const { page, content } = startContent();

      content.dispose();

      assert.equal(page.root.dataset.xnfLoading, undefined);
      assert.equal(page.win.timeouts.size, 0);
    });
  });

  describe("saved editions", () => {
    const firstTen = numberedIds(1, 10);
    const newPosts = () => tweetRows(numberedIds(101, 115));
    const store = (...editions) => Object.assign(fakeChrome.localData, editionItems(...editions));
    const saveFromAnotherTab = (edition) =>
      fakeChrome.emitChange({ [Edition.editionStorageKey(edition.feedKey)]: { newValue: edition } }, "local");

    beforeEach((t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW });
    });

    test("loads settings and editions together, so a reload replays the saved posts", async () => {
      store(savedEdition("home", firstTen, NOW - HOUR_MS));

      const { page, content } = startContent({ tweetLimit: 3 }, { cells: newPosts() });
      await content.ready;

      assert.deepEqual(page.replayedIds(), ["1", "2", "3"]);
    });

    test("stores a new edition next to the other feeds' editions", async () => {
      const list = savedEdition("list:42", ["51"]);
      store(list);

      const { content } = startContent({}, { cells: tweetRows(numberedIds(1, 12)) });
      await content.ready;
      await flushStorage();

      const { "xnfEdition:home": home, "xnfEdition:list:42": untouchedList } = fakeChrome.localData;
      assert.deepEqual(untouchedList, list);
      assert.deepEqual(postIds(home), firstTen);
      assert.equal(home.createdAt, NOW);
    });

    test("tabs on different feeds never overwrite each other, even before they hear of each other's saves", async () => {
      const unheard = { addListener() {}, removeListener() {} };
      const chromeApi = { storage: { ...fakeChrome.storage, onChanged: unheard } };
      const home = startContent({}, { pathname: "/home" }, chromeApi);
      const list = startContent({}, { pathname: "/i/lists/42" }, chromeApi);
      await Promise.all([home.content.ready, list.content.ready]);

      home.page.setCells(tweetRows(firstTen));
      home.content.controller.sync();
      await flushStorage();
      list.page.setCells(tweetRows(numberedIds(51, 60)));
      list.content.controller.sync();
      await flushStorage();

      assert.deepEqual(Object.keys(fakeChrome.localData).sort(), ["xnfEdition:home", "xnfEdition:list:42"]);
      assert.deepEqual(postIds(fakeChrome.localData["xnfEdition:home"]), firstTen);
      assert.deepEqual(postIds(fakeChrome.localData["xnfEdition:list:42"]), numberedIds(51, 60));
    });

    test("shows an edition that another tab finished", async () => {
      const { page, content } = startContent();
      await content.ready;

      saveFromAnotherTab(savedEdition("home", firstTen));

      assert.deepEqual(page.replayedIds(), firstTen);
    });

    test("an edition saved while the initial load is in flight wins over the loaded one", async () => {
      store(savedEdition("home", numberedIds(51, 60), NOW - HOUR_MS));
      fakeChrome.holdGets();
      const { page, content } = startContent({}, { cells: newPosts() });

      saveFromAnotherTab(savedEdition("home", firstTen));
      saveFromAnotherTab(savedEdition("list:42", ["1"]));
      fakeChrome.releaseGets();
      await content.ready;

      assert.deepEqual(page.replayedIds(), firstTen);
    });

    test("a storage echo of its own save does not trigger another save", async () => {
      const { content } = startContent({}, { cells: tweetRows(numberedIds(1, 12)) });
      const saves = [];
      fakeChrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === "local") saves.push(changes);
      });

      await content.ready;
      await flushStorage();
      await flushStorage();

      assert.equal(saves.length, 1);
    });

    test("offers the new edition within a minute of the window ending, without any page activity", async (t) => {
      store(savedEdition("home", firstTen));
      const { page, content } = startContent({}, { cells: newPosts() });
      await content.ready;
      const hiddenAtFirst = page.refreshButton().hidden;
      const [tick] = page.win.intervals.values();

      t.mock.timers.setTime(NOW + 5 * HOUR_MS);
      tick.callback();
      page.win.flushFrames();

      assert.equal(hiddenAtFirst, true);
      assert.equal(tick.delay, MINUTE_MS);
      assert.equal(page.refreshButton().hidden, false);
    });

    test("loading the new edition removes only the expired one from storage", async (t) => {
      const list = savedEdition("list:42", ["51"]);
      store(savedEdition("home", firstTen), list);
      const { page, content } = startContent({}, { cells: newPosts() });
      page.win.location.reload = () => {};
      await content.ready;
      t.mock.timers.setTime(NOW + 5 * HOUR_MS);
      content.controller.sync();

      page.refreshButton().click();
      await flushStorage();

      assert.deepEqual(fakeChrome.localData, editionItems(list));
    });

    test("keeps editions for the visit when storage.local is unavailable", async () => {
      delete fakeChrome.storage.local;
      const { page, content } = startContent({}, { cells: tweetRows(numberedIds(1, 12)) });
      await content.ready;

      page.navigate("/search");
      content.controller.sync();
      page.navigate("/home");
      content.controller.sync();

      assert.deepEqual(page.replayedIds(), firstTen);
      assert.equal(console.warn.mock.callCount(), 0);
    });

    test("dispose stops the countdown and removes the saved posts from the page", async () => {
      store(savedEdition("home", firstTen));
      const { page, content } = startContent({}, { cells: newPosts() });
      await content.ready;

      content.dispose();
      saveFromAnotherTab(savedEdition("home", firstTen));

      assert.equal(page.win.intervals.size, 0);
      assert.equal(page.replayView(), null);
      assert.equal(page.timeline.dataset.xnfReplayHidden, undefined);
    });
  });
});

function createFakeControl(props = {}) {
  const listeners = new Map();
  const attributes = new Map();
  return {
    value: "",
    checked: false,
    disabled: true,
    hidden: false,
    textContent: "",
    dataset: {},
    focused: false,
    ...props,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    focus() {
      this.focused = true;
    },
    fire(type) {
      return Promise.all((listeners.get(type) ?? []).map((listener) => listener()));
    },
  };
}

function createPopupDocument() {
  const elements = {
    "toggle-enabled": createFakeControl(),
    "status-badge": createFakeControl(),
    "feed-controls": createFakeControl(),
    "mode-following": createFakeControl(),
    "mode-list": createFakeControl(),
    "list-field": createFakeControl({ hidden: true }),
    "list-input": createFakeControl(),
    "list-feedback": createFakeControl(),
    "limit-input": createFakeControl(),
    "preset-10": createFakeControl(),
    "preset-15": createFakeControl(),
    "preset-20": createFakeControl(),
    "window-input": createFakeControl(),
    "window-preset-1": createFakeControl(),
    "window-preset-3": createFakeControl(),
    "window-preset-5": createFakeControl(),
    "window-preset-12": createFakeControl(),
    "window-status": createFakeControl(),
    "toggle-trending": createFakeControl(),
  };
  const intervals = [];
  const defaultView = { intervals, setInterval: (callback, delay) => intervals.push({ callback, delay }) };
  return { elements, defaultView, getElementById: (id) => elements[id] ?? null };
}

describe("popup.js", () => {
  async function openPopup(stored = {}, chromeApi = fakeChrome) {
    Object.assign(chromeApi.data, stored);
    const doc = createPopupDocument();
    const popup = initPopup({ doc, chromeApi });
    await popup.ready;
    return { el: doc.elements, popup, intervals: doc.defaultView.intervals };
  }

  test("renders stored settings and enables the controls", async () => {
    const { el } = await openPopup({
      feedMode: "list",
      listId: "42",
      tweetLimit: 20,
      editionWindowHours: 3,
      hideTrending: false,
    });

    assert.equal(el["toggle-enabled"].checked, true);
    assert.equal(el["toggle-enabled"].disabled, false);
    assert.equal(el["feed-controls"].disabled, false);
    assert.equal(el["status-badge"].textContent, "Active");
    assert.equal(el["mode-list"].checked, true);
    assert.equal(el["list-field"].hidden, false);
    assert.equal(el["list-input"].value, "42");
    assert.equal(el["limit-input"].value, "20");
    assert.equal(el["preset-20"].getAttribute("aria-pressed"), "true");
    assert.equal(el["preset-15"].getAttribute("aria-pressed"), "false");
    assert.equal(el["window-input"].value, "3");
    assert.equal(el["window-preset-3"].getAttribute("aria-pressed"), "true");
    assert.equal(el["window-preset-5"].getAttribute("aria-pressed"), "false");
    assert.equal(el["toggle-trending"].checked, false);
  });

  test("turning the master switch off disables the sub-controls and shows Paused", async () => {
    const { el } = await openPopup();

    el["toggle-enabled"].checked = false;
    await el["toggle-enabled"].fire("change");

    assert.equal(el["feed-controls"].disabled, true);
    assert.equal(el["status-badge"].textContent, "Paused");
    assert.equal(el["status-badge"].dataset.state, "paused");
    assert.equal(fakeChrome.data.enabled, false);
  });

  test("switching to a Specific List reveals the field and saves a pasted List URL", async () => {
    const { el } = await openPopup();

    el["mode-list"].checked = true;
    el["mode-following"].checked = false;
    await el["mode-list"].fire("change");
    const fieldHidden = el["list-field"].hidden;
    el["list-input"].value = "https://x.com/i/lists/987?s=20";
    await el["list-input"].fire("input");

    assert.equal(fieldHidden, false);
    assert.equal(el["list-input"].focused, true);
    assert.equal(fakeChrome.data.feedMode, "list");
    assert.equal(fakeChrome.data.listId, "987");
    assert.equal(el["list-feedback"].dataset.state, "ok");
  });

  test("an invalid List entry shows an error and is not saved", async () => {
    const { el } = await openPopup({ feedMode: "list", listId: "42" });

    el["list-input"].value = "not a list";
    await el["list-input"].fire("input");

    assert.equal(el["list-feedback"].dataset.state, "error");
    assert.equal(el["list-input"].getAttribute("aria-invalid"), "true");
    assert.equal(fakeChrome.data.listId, "42");
  });

  test("preset pills save the post limit", async () => {
    const { el } = await openPopup();

    await el["preset-20"].fire("click");

    assert.equal(fakeChrome.data.tweetLimit, 20);
    assert.equal(el["limit-input"].value, "20");
    assert.equal(el["preset-20"].getAttribute("aria-pressed"), "true");
  });

  test("typing a post limit saves it, clamping out-of-range values on commit", async () => {
    const { el } = await openPopup();

    el["limit-input"].value = "42";
    await el["limit-input"].fire("input");
    const savedWhileTyping = fakeChrome.data.tweetLimit;
    el["limit-input"].value = "150";
    await el["limit-input"].fire("input");
    await el["limit-input"].fire("change");

    assert.equal(savedWhileTyping, 42);
    assert.equal(fakeChrome.data.tweetLimit, 100);
    assert.equal(el["limit-input"].value, "100");
  });

  for (const hours of [1, 3, 5, 12]) {
    test(`the ${hours}h preset saves the edition window`, async () => {
      const { el } = await openPopup({ editionWindowHours: 24 });

      await el[`window-preset-${hours}`].fire("click");

      assert.equal(fakeChrome.data.editionWindowHours, hours);
      assert.equal(el["window-input"].value, String(hours));
      assert.equal(el[`window-preset-${hours}`].getAttribute("aria-pressed"), "true");
    });
  }

  test("typing an edition window saves it, clamping out-of-range values on commit", async () => {
    const { el } = await openPopup();

    el["window-input"].value = "8";
    await el["window-input"].fire("input");
    const savedWhileTyping = fakeChrome.data.editionWindowHours;
    el["window-input"].value = "48";
    await el["window-input"].fire("input");
    const savedOutOfRange = fakeChrome.data.editionWindowHours;
    await el["window-input"].fire("change");

    assert.equal(savedWhileTyping, 8);
    assert.equal(savedOutOfRange, 8);
    assert.equal(fakeChrome.data.editionWindowHours, 24);
    assert.equal(el["window-input"].value, "24");
  });

  test("clearing the edition window restores the saved value", async () => {
    const { el } = await openPopup({ editionWindowHours: 3 });

    el["window-input"].value = "";
    await el["window-input"].fire("input");
    await el["window-input"].fire("change");

    assert.equal(fakeChrome.data.editionWindowHours, 3);
    assert.equal(el["window-input"].value, "3");
  });

  describe("window status", () => {
    beforeEach((t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW });
    });

    const saveEditions = (...editions) => Object.assign(fakeChrome.localData, editionItems(...editions));

    test("says the window is off at 0 hours, even with an edition saved", async () => {
      saveEditions(savedEdition("home", numberedIds(1, 10)));

      const { el } = await openPopup({ editionWindowHours: 0 });

      assert.equal(el["window-status"].dataset.state, "hint");
      assert.match(el["window-status"].textContent, /Window off/);
    });

    test("describes the window when no edition is locked", async () => {
      saveEditions(savedEdition("home", numberedIds(1, 10), NOW - 5 * HOUR_MS));

      const { el } = await openPopup();

      assert.equal(el["window-status"].dataset.state, "hint");
      assert.match(el["window-status"].textContent, /locked for 5h across reloads/);
    });

    test("calls a full edition locked and says when the next one unlocks", async () => {
      saveEditions(savedEdition("home", numberedIds(1, 10), NOW - 2 * HOUR_MS - 30 * MINUTE_MS));

      const { el } = await openPopup();

      assert.equal(el["window-status"].dataset.state, "ok");
      assert.match(el["window-status"].textContent, /^Locked \(10\/10 posts\) · next in 2h 30m \(at .+\)$/);
    });

    test("calls a half-read edition filling and says when its window ends", async () => {
      saveEditions(savedEdition("home", numberedIds(1, 7), NOW - 2 * HOUR_MS - 30 * MINUTE_MS));

      const { el } = await openPopup();

      assert.equal(el["window-status"].dataset.state, "hint");
      assert.match(el["window-status"].textContent, /^Filling \(7\/10 posts\) · window ends in 2h 30m \(at .+\)$/);
    });

    test("keeps the countdown and the post count current while the popup stays open", async (t) => {
      saveEditions(savedEdition("home", numberedIds(1, 7)));
      const { el, intervals } = await openPopup();
      const [refresh] = intervals;

      saveEditions(savedEdition("home", numberedIds(1, 10)));
      t.mock.timers.setTime(NOW + 10 * MINUTE_MS);
      await refresh.callback();

      assert.equal(intervals.length, 1);
      assert.ok(refresh.delay <= MINUTE_MS);
      assert.match(el["window-status"].textContent, /^Locked \(10\/10 posts\) · next in 4h 50m/);
    });

    test("follows the selected List's own edition", async () => {
      saveEditions(savedEdition("home", numberedIds(1, 10)), savedEdition("list:42", numberedIds(1, 3)));

      const { el } = await openPopup({ feedMode: "list", listId: "42" });

      assert.match(el["window-status"].textContent, /^Filling \(3\/10 posts\)/);
    });
  });

  test("the trending switch saves its state", async () => {
    const { el } = await openPopup();

    el["toggle-trending"].checked = false;
    await el["toggle-trending"].fire("change");

    assert.equal(fakeChrome.data.hideTrending, false);
  });

  test("reverts the controls when saving fails", async () => {
    const failingChrome = createFakeChrome({}, { setError: "write failed" });
    globalThis.chrome = failingChrome;
    const { el, popup } = await openPopup({}, failingChrome);

    await el["preset-20"].fire("click");
    await el["window-preset-12"].fire("click");
    el["toggle-enabled"].checked = false;
    await el["toggle-enabled"].fire("change");

    assert.equal(popup.getSettings().tweetLimit, 10);
    assert.equal(el["limit-input"].value, "10");
    assert.equal(el["window-input"].value, "5");
    assert.equal(el["toggle-enabled"].checked, true);
    assert.equal(el["status-badge"].textContent, "Active");
  });
});

describe("styles.css", () => {
  const css = readText("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectorText, body]) => ({
    selectors: selectorText.split(/,(?![^(]*\))/).map((selector) => selector.trim()),
    body,
  }));
  const hidingRules = rules.filter((rule) => /display:\s*none/.test(rule.body));
  const stripNegations = (selector) => {
    let result = "";
    let depth = 0;
    for (let i = 0; i < selector.length; i += 1) {
      if (depth === 0 && selector.startsWith(":not(", i)) {
        depth = 1;
        i += 4;
        continue;
      }
      if (depth > 0) {
        if (selector[i] === "(") depth += 1;
        if (selector[i] === ")") depth -= 1;
        continue;
      }
      result += selector[i];
    }
    return result;
  };

  test("has balanced braces", () => {
    assert.equal((css.match(/{/g) || []).length, (css.match(/}/g) || []).length);
  });

  test("scopes every rule under the enabled flag", () => {
    const unscoped = rules
      .flatMap((rule) => rule.selectors)
      .filter((selector) => !selector.startsWith(':root:not([data-xnf-enabled="off"])'));

    assert.deepEqual(unscoped, []);
  });

  test("hides only extension-marked feed elements and sidebar modules", () => {
    const selectors = hidingRules.flatMap((rule) => rule.selectors);
    const offTarget = selectors.filter(
      (selector) => !/\[data-xnf-(blocked|for-you|replay-hidden)="true"\]$/.test(selector) && !selector.includes('[data-testid="sidebarColumn"]')
    );

    assert.ok(selectors.length > 0);
    assert.deepEqual(offTarget, []);
  });

  test("scopes trending rules to the hide-trending switch", () => {
    const sidebarSelectors = hidingRules
      .flatMap((rule) => rule.selectors)
      .filter((selector) => selector.includes("sidebarColumn"));

    assert.ok(sidebarSelectors.length >= 4);
    for (const selector of sidebarSelectors) {
      assert.ok(selector.includes(':not([data-xnf-hide-trending="off"])'), selector);
    }
  });

  test("never hides the search box, messages, or post threads", () => {
    const targets = hidingRules.flatMap((rule) => rule.selectors).map(stripNegations);

    for (const target of targets) {
      assert.doesNotMatch(target, /search|messages|status|conversation|dm/i, target);
    }
  });

  for (const [moment, attribute] of [
    ["while switching to Following", "data-xnf-switching"],
    ["until storage has loaded", "data-xnf-loading"],
  ]) {
    test(`masks the timeline ${moment}`, () => {
      const mask = rules.find((rule) =>
        rule.selectors.includes(
          `:root:not([data-xnf-enabled="off"])[${attribute}="true"] [data-testid="primaryColumn"] section[role="region"]`
        )
      );

      assert.ok(mask);
      assert.match(mask.body, /opacity:\s*0 !important/);
    });
  }

  test("collapses the live timeline behind a saved edition without display: none", () => {
    const { body } = rules.find((rule) =>
      rule.selectors.includes(':root:not([data-xnf-enabled="off"]) [data-xnf-replay-hidden="true"]')
    );

    assert.match(body, /visibility:\s*hidden !important/);
    assert.match(body, /(?<!-)height:\s*0 !important/);
    assert.doesNotMatch(body, /display:/);
  });

  for (const id of ["xnf-edition-view", "xnf-end-card"]) {
    test(`gives #${id} light text on X's dark theme`, () => {
      const darkTheme = rules.find((rule) =>
        rule.selectors.includes(`:root:not([data-xnf-enabled="off"])[data-theme="dark"] #${id}`)
      );

      assert.ok(darkTheme);
      assert.match(darkTheme.body, /rgb\(231, 233, 234\)/);
    });
  }
});
