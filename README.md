# X Newspaper Feed

A Manifest V3 Chrome extension that turns X (`x.com` / `twitter.com`) from an endless doomscroll into a finite newspaper: **Following** (or a single **List**) only, the same 10 posts for 5 hours, and then the end.

## Why?

Most X doomscrolling is driven by two traps: the algorithmic **For You** feed and **infinite scroll**. Instead of blocking X completely, X Newspaper Feed removes both hooks while leaving Search, DMs, Bookmarks, profiles, and direct post links working normally.

## Features

- **No "For You" tab:** Hides the **For You** tab completely on `/home`. If X loads onto **For You** by default, the extension briefly masks the timeline, automatically switches you to **Following**, and ignores any lingering "For You" posts so they never spend your post budget.
- **Specific List mode (optional):** Paste any X List URL or ID in the popup, and visiting `x.com` or `x.com/home` automatically takes you straight to that List instead.
- **Same edition until the window ends:** Your first visit saves an edition of **10 posts** and locks it for **5 hours**. Reloading, opening a new tab, or restarting the browser shows those exact posts again, as saved copies that link to the originals on X. Once the window expires, a fresh edition unlocks. Following and each List keep separate editions, and both numbers are adjustable.
- **Hard stop instead of infinite scroll:** Caps your feed at a fixed number of posts (default **10**, configurable **1–100** with quick presets `10`, `15`, `20`). Once you reach the limit:
  - Additional posts and loading spinners are hidden and the virtualized timeline height is clamped so there is no blank scroll void.
  - Scrolling back **up** still displays your N posts cleanly, even when X recycles off-screen DOM nodes.
  - An **"End of today's feed"** card appears with quick links to **Search**, **Messages**, and **Bookmarks** — and intentionally no *"Load more"* button.
- **Non-feed pages stay untouched:** Direct post/thread links (`/<user>/status/<id>`), **Search**, **Messages (DMs)**, **Bookmarks**, **Notifications**, **Settings**, and user profiles are never capped or redirected. Opening a post and going back keeps the same edition instead of refilling it.
- **Quiet right sidebar (optional, on by default):** Hides Trends / "What's happening", "Who to follow", and Premium upsells while keeping the Search box usable.

## Installation (Chrome / Chromium)

1. Download this repository:
   - **Git:** `git clone https://github.com/KaavinB/x-newspaper-feed.git`
   - **ZIP:** Click **Code → Download ZIP** and unzip it.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `x-newspaper-feed` folder.
5. Open or refresh `x.com`. Pin the extension in your toolbar to adjust your edition size or switch to a List.

## Popup Settings

| Setting | Default | Description |
| --- | --- | --- |
| **Enable Newspaper Feed** | On | Master switch for the extension. |
| **Feed source** | Following | Choose **Following** or **Specific List** (accepts a List URL or numeric ID). |
| **Posts per edition** | 10 | Quick presets (`10` / `15` / `20`) or any integer from `1` to `100`. |
| **Edition window** | 5h | How long an edition stays locked: quick presets (`1h` / `3h` / `5h` / `12h`) or any whole number of hours from `0` to `24`. `0` turns the lock off, so every reload fetches fresh posts. |
| **Hide trending sidebar** | On | Hides Trends, "Who to follow", and Premium prompts; keeps Search. |

Changes save via `chrome.storage.sync` and apply immediately to open X tabs. While an edition is locked, the popup shows how many posts it holds and when the next one unlocks.

### How to use a Specific List

1. On X, open **Lists** from the sidebar and pick the List you want.
2. Copy the URL from your address bar (e.g. `https://x.com/i/lists/1234567890`).
3. Open the extension popup, choose **Specific List**, and paste the URL (or just the numeric ID).

## Privacy & Permissions

- **Permissions requested:** `storage` only. Settings sync through `chrome.storage.sync`; saved editions stay on your device in `chrome.storage.local`.
- **Network / tracking:** None. Everything runs locally in your browser on `https://x.com/*` and `https://twitter.com/*`.

## Project Structure

| File | Purpose |
| --- | --- |
| `manifest.json` | Chrome Extension Manifest V3 configuration. |
| `state.js` | Settings validation, List URL parser, route classifier, and storage helpers. |
| `edition.js` | Saved editions: post snapshots, local storage, window expiry, countdowns, and the saved-post view. |
| `feed.js` | Home tab locking, tweet ID tracking, virtualized list clamping, and end card. |
| `content.js` | Observes X's SPA navigation, DOM updates, image loads, and synced settings. |
| `styles.css` | Zero-FOUC hiding rules, clamp guard, sidebar cleanup, and saved-edition and end-card styling. |
| `popup.html`, `popup.css`, `popup.js` | Editorial light/dark toolbar popup UI. |
| `icons/` | 16, 48, and 128 px newspaper icons. |
| `tests/extension.test.mjs` | Zero-dependency automated test suite. |

## Running Tests

Requires Node.js 20+ (no `npm install` needed):

```sh
node --test tests/extension.test.mjs
```

## Companion Extension

- **[YouTube Title Only](https://github.com/KaavinB/youtube-title-only)** — Hides YouTube video thumbnails so only the titles remain.

## License

[MIT](LICENSE)
