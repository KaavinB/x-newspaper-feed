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
const Feed = require("../feed.js");
const { initContent } = require("../content.js");
const { initPopup } = require("../popup.js");

/*
 * In-memory chrome.storage double that mimics Chrome's callback API:
 * callbacks run asynchronously, failures are reported via runtime.lastError,
 * and set() notifies onChanged listeners with { key: { oldValue, newValue } }.
 */
function createFakeChrome(initial = {}, { getError, setError } = {}) {
  const data = { ...initial };
  const listeners = new Set();
  const heldGets = [];
  let holdGets = false;

  const chromeApi = {
    runtime: { lastError: undefined },
    storage: {
      sync: {
        get(defaults, callback) {
          const respond = () => {
            if (getError) chromeApi.runtime.lastError = { message: getError };
            callback(getError ? undefined : { ...defaults, ...data });
            chromeApi.runtime.lastError = undefined;
          };
          if (holdGets) heldGets.push(respond);
          else queueMicrotask(respond);
        },
        set(items, callback) {
          queueMicrotask(() => {
            if (setError) {
              chromeApi.runtime.lastError = { message: setError };
              callback();
              chromeApi.runtime.lastError = undefined;
              return;
            }
            const changes = {};
            for (const [key, newValue] of Object.entries(items)) {
              changes[key] = { oldValue: data[key], newValue };
              data[key] = newValue;
            }
            callback();
            chromeApi.emitChange(changes, "sync");
          });
        },
      },
      onChanged: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    },
    data,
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

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.ownText = "";
    this.offsetTop = 0;
    this.offsetHeight = 0;
    this.clickCount = 0;
    this.onClick = null;
    this.dataset = createDataset(this);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.ownText = String(value);
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  appendChild(child) {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    child.remove();
    const index = this.children.indexOf(reference);
    if (index < 0) throw new Error("insertBefore: reference is not a child");
    child.parentNode = this;
    this.children.splice(index, 0, child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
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
    if (typeof child === "string") el.ownText += child;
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
  let nextFrame = 1;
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
  };
}

function controllerFor(page, overrides = {}) {
  const settings = { ...State.DEFAULT_SETTINGS, ...overrides };
  const controller = Feed.createFeedController({ doc: page.doc, win: page.win, getSettings: () => settings });
  return { controller, settings };
}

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
    assert.deepEqual(contentScript.js, ["state.js", "feed.js", "content.js"]);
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

    assert.ok(referenced.includes("state.js") && referenced.includes("popup.js"));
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
  test("defaults to a 15-post Following feed with the trending sidebar hidden", () => {
    assert.deepEqual(State.DEFAULT_SETTINGS, {
      enabled: true,
      feedMode: "following",
      listId: "",
      tweetLimit: 15,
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
    ["abc", 15],
    ["", 15],
    [null, 15],
    [Number.NaN, 15],
  ]) {
    test(`clampTweetLimit(${JSON.stringify(input)}) is ${expected}`, () => {
      assert.equal(State.clampTweetLimit(input), expected);
    });
  }

  test("normalizeSettings sanitizes every field and drops unknown keys", () => {
    const normalized = State.normalizeSettings({
      enabled: "yes",
      feedMode: "for-you",
      listId: "https://x.com/i/lists/77",
      tweetLimit: 500,
      hideTrending: false,
      extra: 1,
    });

    assert.deepEqual(normalized, {
      enabled: true,
      feedMode: "following",
      listId: "77",
      tweetLimit: 100,
      hideTrending: false,
    });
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

    const settings = await State.loadSettings(fakeChrome.storage.sync);

    assert.deepEqual(settings, { ...State.DEFAULT_SETTINGS, feedMode: "list", listId: "42", tweetLimit: 100 });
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
      feedMode: "nonsense",
      extra: true,
    });

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(fakeChrome.data, { listId: "55", tweetLimit: 1 });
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
    const current = { ...State.DEFAULT_SETTINGS, tweetLimit: 30, hideTrending: false };

    const next = State.extractChangedSettings(
      { feedMode: { newValue: "list" }, listId: { newValue: "9" }, tweetLimit: { oldValue: 30 } },
      current
    );

    assert.deepEqual(next, { ...State.DEFAULT_SETTINGS, feedMode: "list", listId: "9", hideTrending: false });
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

  test("end card names the edition size and links out without a load-more control", () => {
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
    assert.equal(card.querySelector("button"), null);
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
      page.forYouTab.setAttribute("aria-selected", "false");
      page.followingTab.setAttribute("aria-selected", "true");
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
    page.followingTab.onClick = () => {
      // Tab flips immediately, while old For You cells are still briefly in the DOM.
      page.forYouTab.setAttribute("aria-selected", "false");
      page.followingTab.setAttribute("aria-selected", "true");
    };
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

  test("returning to home after opening a post keeps the same edition", () => {
    const { page, controller } = capReachedPage();
    page.navigate("/alice/status/123");
    controller.sync();

    page.navigate("/home");
    page.setCells(tweetRows(["4", "5", "6", "7"], 3));
    controller.sync();

    assert.deepEqual(page.visibleIds(), []);
    assert.ok(page.endCard());
  });

  test("turning the extension off removes every change", () => {
    const page = createXPage({ selectedTab: "forYou", cells: tweetRows(["1", "2", "3"]) });
    const { controller, settings } = controllerFor(page, { tweetLimit: 1 });
    controller.sync();
    page.forYouTab.setAttribute("aria-selected", "false");
    page.followingTab.setAttribute("aria-selected", "true");
    controller.sync();

    settings.enabled = false;
    controller.sync();

    assert.deepEqual(xnfAttributesIn(page.doc), []);
    assert.equal(page.endCard(), null);
    assert.equal(page.wrapper.style.minHeight, "5000px");
  });
});

describe("content.js", () => {
  function startContent(stored = {}, pageOptions = {}) {
    Object.assign(fakeChrome.data, stored);
    const page = createXPage(pageOptions);
    const content = initContent({ chromeApi: fakeChrome, win: page.win, doc: page.doc });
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
    "toggle-trending": createFakeControl(),
    "preset-10": createFakeControl(),
    "preset-15": createFakeControl(),
    "preset-20": createFakeControl(),
  };
  return { elements, getElementById: (id) => elements[id] ?? null };
}

describe("popup.js", () => {
  async function openPopup(stored = {}, chromeApi = fakeChrome) {
    Object.assign(chromeApi.data, stored);
    const doc = createPopupDocument();
    const popup = initPopup({ doc, chromeApi });
    await popup.ready;
    return { el: doc.elements, popup };
  }

  test("renders stored settings and enables the controls", async () => {
    const { el } = await openPopup({ feedMode: "list", listId: "42", tweetLimit: 20, hideTrending: false });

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

    await el["preset-10"].fire("click");
    el["toggle-enabled"].checked = false;
    await el["toggle-enabled"].fire("change");

    assert.equal(popup.getSettings().tweetLimit, 15);
    assert.equal(el["limit-input"].value, "15");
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
      (selector) => !/\[data-xnf-(blocked|for-you)="true"\]$/.test(selector) && !selector.includes('[data-testid="sidebarColumn"]')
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

  test("masks the timeline while switching to Following", () => {
    const mask = rules.find((rule) =>
      rule.selectors.includes(
        ':root:not([data-xnf-enabled="off"])[data-xnf-switching="true"] [data-testid="primaryColumn"] section[role="region"]'
      )
    );

    assert.ok(mask);
    assert.match(mask.body, /opacity:\s*0 !important/);
  });
});
