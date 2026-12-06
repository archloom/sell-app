# Tests

```bash
npm test                          # all files matching test/**/*.test.js
node --test test/items.test.js    # one file
```

Uses Node's built-in `node:test` runner; no extra dependencies. Each test file starts the
real server (`src/server.js`) as a child process on a random free port with a fresh temporary
`DATA_DIR`, then calls it over HTTP with `fetch`. Nothing touches `./data` or the real Claude API.

## Adding tests for a feature

Create `test/<feature>.test.js`; it is picked up automatically.

```js
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, login, createItem, api } from "./helpers.js";

let server, cookie;
before(async () => { server = await startServer(); cookie = await login(server); });
after(async () => { await server?.stop(); });

test("my feature", async () => {
  const item = await createItem(server, cookie, { title: "Lamp", status: "listed" }, { photos: 1 });
  const r = await api(server, `/api/items/${item.id}`, { cookie });
  assert.equal(r.status, 200);
});
```

## Helpers (`test/helpers.js`)

| Helper | What it does |
|---|---|
| `startServer({ env, password, dataDir })` | Starts the app; returns `{ url, port, dataDir, password, logs, stop() }`. Extra env vars go in `env` (set one to `undefined` to remove it). Waits for `/api/health`. |
| `api(server, path, { method, body, cookie, headers })` | `fetch` wrapper; JSON or `FormData` body. Returns `{ status, headers, body }` (body parsed as JSON when possible). |
| `login(server)` | Logs in and returns the `session=...` cookie string. |
| `createItem(server, cookie, fields, { photos })` | `POST /api/items` as multipart. `photos` is a count (generated images) or an array of Buffers. |
| `makeImage({ width, height, color, format })` | Generates a test image with sharp. |
| `startFakeClaude(handler)` | Local fake of `POST /v1/messages`. Start the app with `env: claude.env` (sets `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY=test`). `handler(body, { index })` returns a message or `{ status, body }` for errors. All requests are kept in `claude.requests`. |
| `fakeMessage({ content, stop_reason, usage, ... })` | Builds a Messages-API-shaped response. |
| `isResearchRequest(body)` / `isListingRequest(body)` | Recognize the research call (has the web search tool) and the listing call (has `output_config.format`). |
| `waitFor(fn, { timeout })` | Polls until `fn()` returns something truthy (e.g. an agent run finishing). |
| `tempDir()`, `freePort()`, `sleep(ms)` | Small utilities. |

Each `startServer()` is a separate process with its own database, so files run in parallel
safely. Always `await server.stop()` in `after()`; it also deletes the temp data folder.

## End-to-end tests

```bash
npm run e2e                            # all files matching e2e/*.e2e.js (about 30 s)
node --test e2e/sale.e2e.js            # one file
```

Browser tests with `node:test` and the `playwright` library (headless Chromium). Playwright is not a
package.json dependency: it must already be installed where Node's CommonJS resolution finds it
(e.g. a global install); `e2e/harness.js` loads it with `createRequire`. `npm test` does not run them.

Each file starts its own server (fresh `DATA_DIR`, random port), a fake Claude API whose default
handler answers each kind of AI request (research, listing, marketplace versions, chat draft,
price decision; see `requestKind()` in `e2e/harness.js`) and one Chromium. Tests fail on any page
error or unexpected console error (`env.assertClean()`; expected ones are allowed with `env.allowOnce()`).

| File | Covers |
|---|---|
| `listing.e2e.js` | Create item with photos + notes, AI listing steps, apply all, edit, list; marketplace versions (generate, counters, copy buttons via the clipboard, posted + grid badge) |
| `sale.e2e.js` | Full sale: store search, inquiry with offer, buyer chat, unread chat, min price, AI-drafted reply, polling, new offer, accept + reserve, sold price, storefront, Insights, price history |
| `pricing.e2e.js` | Stale reminder, re-check from the editor (edit + apply), re-check and apply from the Insights stale list |
| `inquiries-auth.e2e.js` | Inquiries mark read / delete / empty state; wrong password, Enter to submit, logout, expired session |
| `edge.e2e.js` | Empty states, HTML/script text shown as text, long text, no / 12 photos, price 0 / empty, EUR / COP, keyboard |
| `mobile.e2e.js` | iPhone 13 emulation of the store, item modal, buyer chat, login and dashboard: horizontal overflow, clipped/overlapping buttons, content spilling out of cards |

Screenshots are written to `$E2E_SHOTS_DIR` (default `<os tmpdir>/sell-app-e2e-shots`), outside the repo.
