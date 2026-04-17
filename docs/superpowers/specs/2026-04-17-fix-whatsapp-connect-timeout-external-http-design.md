# Design — Fix `/instance/connect` timeout caused by unbounded external HTTP calls

**Date:** 2026-04-17
**Status:** Approved
**Scope:** Saneamento de I/O externo no caminho crítico de `GET /instance/connect/:instanceName` (escopo "B" do brainstorm).

---

## 1. Problem

Requests to `GET /instance/connect/:instanceName` abort on the frontend with `AxiosError: timeout of 30000ms exceeded` (client timeout = 30 s). Root-cause analysis traced the block to unbounded external HTTP calls made inside the Baileys `createClient()` path:

1. **`fetchLatestWaWebVersion`** (`src/utils/fetchLatestWaWebVersion.ts`) — `axios.get('https://web.whatsapp.com/sw.js')` without `timeout`. On top of that, `responseType: 'json'` is applied to a JavaScript endpoint, making the regex extraction fail frequently and pushing execution into the fallback `fetchLatestBaileysVersion()`, which **also** performs HTTP to GitHub without timeout.
2. **`whatsapp.baileys.service.ts:609`** — `axios.get(this.localProxy?.host)` in the `proxyscrape` branch, also without timeout.

Because the controller `await`s `createClient()` before responding, any slowness in those outbound calls holds the HTTP response open until the manager aborts.

## 2. Goal / Non-goals

**Goal.** Eliminate every unbounded outbound HTTP call reachable from `/instance/connect/:instanceName`. Turn "hang indefinitely" into "fail in ≤5 s with a clear error." Keep the current route contract and controller flow unchanged.

**Non-goals.**
- No refactor of the controller's blocking shape (deferred to a separate spec — "option C" from the brainstorm).
- No frontend/manager changes.
- No touch to the `/` (health) route, which transitively benefits from the fix.
- No changes to `defineAuthState`, `proxy` object construction, or the socket lifecycle.

## 3. Files touched

| File | Change |
|------|--------|
| `src/utils/fetchLatestWaWebVersion.ts` | Rewrite (cache + timeout + correct `responseType` + hard failure) |
| `src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts` | Add `{ timeout: 5000 }` to the `proxyscrape` `axios.get` on line 609 |
| `test/all.test.ts` | Import the new test file |
| `test/fetchLatestWaWebVersion.test.ts` | New — lightweight unit tests (manual axios mock, no new deps) |

No dependencies added. No schema or migration changes.

## 4. Design — `fetchLatestWaWebVersion`

### 4.1. Public contract (unchanged)

```ts
export const fetchLatestWaWebVersion = async (
  options: AxiosRequestConfig<{}>,
): Promise<{ version: WAVersion; isLatest: boolean }>;
```

### 4.2. Module-level state (singleton per Node process)

- `cache: { version: WAVersion; isLatest: boolean; ts: number } | null` — last successful fetch.
- `inflight: Promise<{ version: WAVersion; isLatest: boolean }> | null` — dedupes concurrent callers.

### 4.3. Constants

- `HTTP_TIMEOUT_MS = 5_000`
- `CACHE_TTL_MS = 6 * 60 * 60 * 1000` (6 hours)

### 4.4. Call resolution order

1. If `cache && Date.now() - cache.ts < CACHE_TTL_MS` → return cached value synchronously (no I/O).
2. Else if `inflight` is not null → `await inflight` and return its result (thundering-herd guard).
3. Else set `inflight = refresh(options)`, `await` it, clear `inflight` in `finally`, return the result.

### 4.5. `refresh(options)` — sequential with hard failure (escopo C do brainstorm)

1. **Primary:** `axios.get<string>('https://web.whatsapp.com/sw.js', { timeout: HTTP_TIMEOUT_MS, responseType: 'text', ...options })`.
   - On success, extract `client_revision` via `/\\?"client_revision\\?":\s*(\d+)/`.
   - If matched: build `version = [2, 3000, +match[1]] as WAVersion`, update `cache` with `isLatest: true`, return.
   - If axios rejects **or** the regex does not match: log `logger.warn('fetchLatestWaWebVersion primary failed', error)` and proceed to step 2.
2. **Fallback:** `fetchLatestBaileysVersion()` wrapped in `Promise.race([fn(), rejectAfter(HTTP_TIMEOUT_MS)])` (the Baileys helper does not accept a timeout option).
   - On success: update `cache` with `isLatest: false`, return.
   - On error/timeout: log `logger.warn('fetchLatestWaWebVersion fallback failed', error)` and throw a single new error:
     ```ts
     throw new Error(
       'Unable to fetch WhatsApp Web version: primary and fallback both failed',
       { cause: <original error> },
     );
     ```
3. **No hardcoded-version fallback.** Callers see the exception propagate. Inside `whatsapp.baileys.service.ts` this surfaces through the existing `try/catch` in `connectToWhatsapp` (line 736) as `InternalServerErrorException`, which the client receives as a proper HTTP 500 instead of a 30 s timeout.

### 4.6. Logging

- `logger` instance: reuse the project-wide `@config/logger.config` `Logger` class with scope `fetchLatestWaWebVersion`.
- On cache hit: no log (hot path).
- On `refresh` success (primary or fallback): `logger.info` with version and source.
- On `refresh` failure at each stage: `logger.warn` with the error.

### 4.7. Shape of the new module (sketch, not final code)

```ts
import axios, { AxiosRequestConfig } from 'axios';
import { fetchLatestBaileysVersion, WAVersion } from 'baileys';
import { Logger } from '@config/logger.config';

const HTTP_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const logger = new Logger('fetchLatestWaWebVersion');

type Result = { version: WAVersion; isLatest: boolean };
type Cached = Result & { ts: number };

let cache: Cached | null = null;
let inflight: Promise<Result> | null = null;

export const fetchLatestWaWebVersion = async (options: AxiosRequestConfig<{}>): Promise<Result> => {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) {
    return { version: cache.version, isLatest: cache.isLatest };
  }
  if (inflight) return inflight;

  inflight = refresh(options).finally(() => { inflight = null; });
  return inflight;
};

// --- internal helpers: refresh(), fetchFromWhatsAppWeb(), fetchFromBaileysFallback(), raceWithTimeout() ---
// --- cache assignment happens in refresh() on success ---

// --- test-only hooks (prefixed `__` to mark as internal) ---
let baileysFallback: () => Promise<{ version: WAVersion }> = fetchLatestBaileysVersion;

export const __resetFetchLatestWaWebVersionState = (): void => {
  cache = null;
  inflight = null;
  baileysFallback = fetchLatestBaileysVersion;
};

export const __setBaileysFallback = (fn: typeof fetchLatestBaileysVersion): void => {
  baileysFallback = fn;
};
```

The `__reset…` / `__set…` exports exist purely so the unit tests can isolate state and swap the Baileys fallback between cases without `jest.resetModules` gymnastics. The `__` prefix signals "test-only" to human readers. `refresh()` internally calls `baileysFallback()` instead of `fetchLatestBaileysVersion()` directly.

## 5. Design — `whatsapp.baileys.service.ts`

One-line change at line 609:

```diff
- const response = await axios.get(this.localProxy?.host);
+ const response = await axios.get(this.localProxy?.host, { timeout: HTTP_TIMEOUT_MS });
```

Where `HTTP_TIMEOUT_MS = 5_000` is a local `const` at the top of the function (or imported from a shared constants file — see §8 "Open question: shared constant").

The existing `try/catch` already degrades the proxy gracefully on failure (`this.localProxy.enabled = false`), so the only observable change is "waits ≤5 s" instead of "waits until the OS gives up."

## 6. Behavior matrix

| Scenario | Before | After |
|----------|--------|-------|
| `web.whatsapp.com/sw.js` fast | ~200 ms per connect | ~200 ms on first connect; ~0 ms for next 6 h |
| `web.whatsapp.com/sw.js` slow (>30 s) | Frontend times out; backend keeps hanging | Fails over to Baileys fallback after 5 s |
| Both primary and fallback slow | Frontend times out; server thread stays blocked | Throws after ≤10 s → controller returns HTTP 500 with explicit message |
| Concurrent connects during cold start | N parallel outbound HTTP calls | One outbound HTTP; siblings await `inflight` |
| `proxyscrape` host unreachable | Hangs until OS gives up | `axios` rejects in 5 s → proxy disabled → connect continues |

## 7. Verification plan

### 7.1. Automated (unit, isolated)

New file: `test/fetchLatestWaWebVersion.test.ts`, added to `test/all.test.ts`'s imports. Two lightweight manual mocks, no new dependency:

- **`axios.get`**: replace `axios.get` with a test-supplied function at the start of each case; restore in `finally`. This covers the primary HTTP call.
- **`fetchLatestBaileysVersion` (from `baileys`)**: the module imports it at top level, so a runtime stub via `require.cache` surgery is unreliable. Instead, the production module is refactored to import it through an internal indirection that tests can override — e.g. an exported `__setBaileysFallback(fn)` setter defaulting to the real `fetchLatestBaileysVersion`. Same `__`-prefix convention as `__resetFetchLatestWaWebVersionState()` to mark it test-only.

Coverage:

1. **Cache hit** — second call within TTL returns immediately; axios is not called a second time.
2. **Cache miss** — first call triggers HTTP; subsequent call within TTL returns the cached value without HTTP.
3. **Primary success** — returns `{ isLatest: true }` with version parsed from mocked `sw.js` body.
4. **Primary fails, fallback succeeds** — returns `{ isLatest: false }` with version from mocked `fetchLatestBaileysVersion`.
5. **Both fail** — rejects with `Error('Unable to fetch WhatsApp Web version: primary and fallback both failed')`; the underlying error is available via `cause`.
6. **Inflight dedupe** — two concurrent callers share a single HTTP call; axios is invoked once.
7. **Timeout applied** — the axios mock observes `config.timeout === 5000`.

`__resetFetchLatestWaWebVersionState()` is called in each test's setup to guarantee isolation.

### 7.2. Manual (on the affected environment)

After deploy, on the production/staging host:

```bash
# 1) Observe outbound latency to the upstream
curl -o /dev/null -sI https://web.whatsapp.com/sw.js \
  -w "dns=%{time_namelookup}s connect=%{time_connect}s total=%{time_total}s http=%{http_code}\n"

# 2) Exercise the endpoint that was timing out
time curl -sS -H "apikey: $APIKEY" \
  "https://<host>/instance/connect/logipex-construir-barauna" | jq .
```

Expected after fix:
- First call: ≤6 s (primary HTTP + createClient + `delay(2000)`).
- Subsequent calls within 6 h: <2.5 s (dominated by the `delay(2000)` in the controller).
- Upstream hard outage: HTTP 500 within ≤10 s with explicit error message (not a 30 s client abort).

### 7.3. Log signals

- `logger.info('Baileys version: …')` — already exists; confirms path executed.
- New: `logger.warn('fetchLatestWaWebVersion primary failed', …)` — surfaces upstream flakiness early.
- New: `logger.warn('fetchLatestWaWebVersion fallback failed', …)` — triggers only when both are down.

## 8. Open question (decide during implementation, not blocking)

**Shared constant for `HTTP_TIMEOUT_MS`?** Both files use 5 000 ms. Options:
- (a) Duplicate the local `const` — minimal surface area, zero coupling.
- (b) Export from `src/utils/fetchLatestWaWebVersion.ts` — reuses value but creates an odd import direction.
- (c) New `src/utils/http.constants.ts` — cleanest but adds a file for two uses.

Recommendation: **(a)**. Two call sites, same literal, different contexts; DRY here introduces coupling with no payoff.

## 9. Risks and mitigations

| Risk | Likelihood | Mitigation |
|------|------------|------------|
| Regex on `sw.js` breaks after WhatsApp changes the asset format | Medium (has happened historically) | Fallback path already handles it; `logger.warn` makes it visible within minutes of the change |
| 6 h TTL causes stuck-on-old-version after an urgent WhatsApp update | Low | Operator can restart the process to clear the in-memory cache; alternatively drop TTL to 1 h (trivial constant change) |
| Strict-failure mode (§4.5) surfaces infra problems that were previously masked | Intentional | This is the chosen behavior (option C). HTTP 500 returned to the frontend is more actionable than a silent client abort |
| Tests added to `test/all.test.ts` but the project has no runner | N/A | The project's convention is to execute `test/all.test.ts` in watch mode via `npm test`; the new file follows that pattern |

## 10. Rollback

Single-commit revert restores prior behavior. No data migration, no config change, no feature flag needed.
