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
