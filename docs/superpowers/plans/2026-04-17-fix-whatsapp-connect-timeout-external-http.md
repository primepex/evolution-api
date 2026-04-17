# Fix `/instance/connect` timeout (external HTTP saneation) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove every unbounded outbound HTTP call from the `/instance/connect/:instanceName` critical path. Turn "hang indefinitely" into "fail in ≤10 s with a clear error."

**Architecture:** Rewrite `src/utils/fetchLatestWaWebVersion.ts` to add (a) a per-process cache with 6 h TTL, (b) an inflight promise to dedupe concurrent callers, (c) a 5 s `timeout` on the primary `axios.get`, (d) `responseType: 'text'` (the endpoint serves JavaScript), (e) a `Promise.race`-based 5 s timeout on the Baileys fallback, and (f) hard-fail propagation when both upstreams are unreachable. Add `{ timeout: 5000 }` to the single unbounded `axios.get` in the `proxyscrape` branch of `whatsapp.baileys.service.ts`. Add a minimal test harness and unit tests — no new dependencies.

**Tech Stack:** TypeScript 5, Node.js 20, `tsx`, `axios`, `baileys`. No Jest/Vitest — a tiny built-in harness using `node:assert/strict` is added under `test/`.

**Spec:** `docs/superpowers/specs/2026-04-17-fix-whatsapp-connect-timeout-external-http-design.md`

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `test/all.test.ts` | Create | Test-suite entrypoint — imports every `*.test.ts` and invokes `runAll()` |
| `test/harness.ts` | Create | Minimal PASS/FAIL harness (`test()`, `beforeEach()`, `runAll()`) using `node:assert/strict` |
| `test/fetchLatestWaWebVersion.test.ts` | Create | Unit tests for the refactored utility |
| `src/utils/fetchLatestWaWebVersion.ts` | Rewrite | Cache + inflight + timeouts + hard-fail per §4 of the spec |
| `src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts` | Modify (line 609) | Add `{ timeout: 5000 }` to the `proxyscrape` `axios.get` |

---

## Task 1: Bootstrap minimal test harness

**Why TDD needs this:** the project has no test runner. To write failing tests first and see them fail, we need a tiny harness that runs tests and exits non-zero on failure.

**Files:**
- Create: `test/harness.ts`
- Create: `test/all.test.ts`

- [ ] **Step 1.1: Create the harness**

Write `test/harness.ts`:

```ts
type TestFn = () => Promise<void> | void;
type Hook = () => Promise<void> | void;

const tests: { name: string; fn: TestFn }[] = [];
const beforeEachHooks: Hook[] = [];

export function test(name: string, fn: TestFn): void {
  tests.push({ name, fn });
}

export function beforeEach(fn: Hook): void {
  beforeEachHooks.push(fn);
}

export async function runAll(): Promise<void> {
  let passed = 0;
  let failed = 0;
  const failures: { name: string; error: unknown }[] = [];

  for (const { name, fn } of tests) {
    try {
      for (const hook of beforeEachHooks) await hook();
      await fn();
      console.log('  \u2713', name);
      passed++;
    } catch (error) {
      console.log('  \u2717', name);
      failures.push({ name, error });
      failed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  for (const { name, error } of failures) {
    console.log(`\n--- FAIL: ${name} ---`);
    console.error(error);
  }
  if (failed > 0) process.exit(1);
}
```

- [ ] **Step 1.2: Create the test-suite entrypoint**

Write `test/all.test.ts`:

```ts
import './fetchLatestWaWebVersion.test';
import { runAll } from './harness';

runAll().catch((error) => {
  console.error(error);
  process.exit(1);
});
```

- [ ] **Step 1.3: Verify harness compiles and runs with no tests yet**

A naive run would fail because `./fetchLatestWaWebVersion.test` does not exist yet. Create a stub to let the harness boot:

```ts
// test/fetchLatestWaWebVersion.test.ts (temporary stub, replaced in Task 2)
export {};
```

Run: `npm test`
Expected: prints `0 passed, 0 failed` and stays in watch mode. Press `Ctrl+C` to exit.

- [ ] **Step 1.4: Commit**

```bash
git add test/harness.ts test/all.test.ts test/fetchLatestWaWebVersion.test.ts
git commit -m "test: add minimal test harness for Node.js built-ins"
```

---

## Task 2: Write failing tests for `fetchLatestWaWebVersion`

These tests describe the target behavior from the spec. They run against the **current** implementation and most should fail (no cache, no inflight dedupe, no timeout assertion, wrong failure propagation).

**Files:**
- Modify: `test/fetchLatestWaWebVersion.test.ts`

- [ ] **Step 2.1: Replace the stub with the full test file**

Write `test/fetchLatestWaWebVersion.test.ts`:

```ts
import assert from 'node:assert/strict';
import axios from 'axios';

import {
  __resetFetchLatestWaWebVersionState,
  __setBaileysFallback,
  fetchLatestWaWebVersion,
} from '../src/utils/fetchLatestWaWebVersion';

import { beforeEach, test } from './harness';

// Capture the real axios.get so each test can swap it in.
const realAxiosGet = axios.get.bind(axios);

type AxiosGetFn = typeof axios.get;

function mockAxiosGet(fn: AxiosGetFn): void {
  (axios as unknown as { get: AxiosGetFn }).get = fn;
}

function restoreAxios(): void {
  (axios as unknown as { get: AxiosGetFn }).get = realAxiosGet;
}

// sw.js body fixture: only the client_revision shape matters.
const swJsBody = (rev: number): string =>
  `self._rc={"client_revision":${rev},"other":"stuff"};`;

beforeEach(() => {
  __resetFetchLatestWaWebVersionState();
  restoreAxios();
});

test('primary: returns version parsed from sw.js and marks isLatest=true', async () => {
  let calls = 0;
  mockAxiosGet((async (_url: string) => {
    calls++;
    return { data: swJsBody(1023000) };
  }) as AxiosGetFn);

  const result = await fetchLatestWaWebVersion({});
  assert.deepEqual(result.version, [2, 3000, 1023000]);
  assert.equal(result.isLatest, true);
  assert.equal(calls, 1);
});

test('cache hit: second call within TTL does not trigger HTTP', async () => {
  let calls = 0;
  mockAxiosGet((async (_url: string) => {
    calls++;
    return { data: swJsBody(1023000) };
  }) as AxiosGetFn);

  await fetchLatestWaWebVersion({});
  await fetchLatestWaWebVersion({});
  assert.equal(calls, 1, 'HTTP should be called exactly once across two invocations');
});

test('inflight dedupe: concurrent callers share a single HTTP call', async () => {
  let calls = 0;
  mockAxiosGet((async (_url: string) => {
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return { data: swJsBody(1023000) };
  }) as AxiosGetFn);

  const [a, b, c] = await Promise.all([
    fetchLatestWaWebVersion({}),
    fetchLatestWaWebVersion({}),
    fetchLatestWaWebVersion({}),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a.version, b.version);
  assert.deepEqual(b.version, c.version);
});

test('primary fails, fallback succeeds: returns isLatest=false', async () => {
  mockAxiosGet((async () => {
    throw new Error('network error');
  }) as AxiosGetFn);
  __setBaileysFallback(async () => ({ version: [2, 9999, 0], isLatest: false }));

  const result = await fetchLatestWaWebVersion({});
  assert.deepEqual(result.version, [2, 9999, 0]);
  assert.equal(result.isLatest, false);
});

test('regex miss on primary (valid HTTP, unexpected body) falls back', async () => {
  mockAxiosGet((async () => ({ data: 'no revision here' })) as AxiosGetFn);
  __setBaileysFallback(async () => ({ version: [2, 9998, 0], isLatest: false }));

  const result = await fetchLatestWaWebVersion({});
  assert.deepEqual(result.version, [2, 9998, 0]);
});

test('both fail: rejects with composite error', async () => {
  mockAxiosGet((async () => {
    throw new Error('primary down');
  }) as AxiosGetFn);
  __setBaileysFallback(async () => {
    throw new Error('fallback down');
  });

  await assert.rejects(
    fetchLatestWaWebVersion({}),
    (error: Error) =>
      /primary and fallback both failed/.test(error.message),
  );
});

test('timeout and responseType are applied to the primary axios call', async () => {
  let observedConfig: { timeout?: number; responseType?: string } | undefined;
  mockAxiosGet((async (_url: string, config: { timeout?: number; responseType?: string }) => {
    observedConfig = config;
    return { data: swJsBody(1023000) };
  }) as AxiosGetFn);

  await fetchLatestWaWebVersion({});
  assert.equal(observedConfig?.timeout, 5000);
  assert.equal(observedConfig?.responseType, 'text');
});

test('caller-provided options do not override timeout', async () => {
  let observedTimeout: number | undefined;
  mockAxiosGet((async (_url: string, config: { timeout?: number }) => {
    observedTimeout = config?.timeout;
    return { data: swJsBody(1023000) };
  }) as AxiosGetFn);

  // The utility must spread caller options BEFORE its own overrides so
  // timeout cannot be weakened from the outside.
  await fetchLatestWaWebVersion({ timeout: 60_000 });
  assert.equal(observedTimeout, 5000);
});

test('fallback timeout: hangs beyond 5 s → treated as failure', async () => {
  mockAxiosGet((async () => {
    throw new Error('primary down');
  }) as AxiosGetFn);
  __setBaileysFallback(() => new Promise(() => { /* never resolves */ }));

  const start = Date.now();
  await assert.rejects(fetchLatestWaWebVersion({}));
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 4_800 && elapsed <= 6_000, `expected ~5 s, got ${elapsed}`);
});
```

- [ ] **Step 2.2: Run tests against the current implementation and expect failures**

Run: `npm test`
Expected: multiple FAIL lines. At least these failures will appear:
- `__resetFetchLatestWaWebVersionState`/`__setBaileysFallback` exports don't exist → SyntaxError/import fails fast.

That's fine — the suite exiting non-zero confirms the harness works and the tests correctly depend on the future contract. Press `Ctrl+C`.

- [ ] **Step 2.3: Commit the red tests**

```bash
git add test/fetchLatestWaWebVersion.test.ts
git commit -m "test(utils): add failing tests for fetchLatestWaWebVersion refactor"
```

---

## Task 3: Rewrite `fetchLatestWaWebVersion`

Implement the contract defined in §4 of the spec. Turns the red tests green.

**Files:**
- Rewrite: `src/utils/fetchLatestWaWebVersion.ts`

- [ ] **Step 3.1: Replace the file contents**

Write `src/utils/fetchLatestWaWebVersion.ts`:

```ts
import { Logger } from '@config/logger.config';
import axios, { AxiosRequestConfig } from 'axios';
import { fetchLatestBaileysVersion, WAVersion } from 'baileys';

const HTTP_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

type Result = { version: WAVersion; isLatest: boolean };
type Cached = Result & { ts: number };

const logger = new Logger('fetchLatestWaWebVersion');

let cache: Cached | null = null;
let inflight: Promise<Result> | null = null;
let baileysFallback: typeof fetchLatestBaileysVersion = fetchLatestBaileysVersion;

export const fetchLatestWaWebVersion = async (options: AxiosRequestConfig<{}>): Promise<Result> => {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) {
    return { version: cache.version, isLatest: cache.isLatest };
  }
  if (inflight) return inflight;

  inflight = refresh(options).finally(() => {
    inflight = null;
  });
  return inflight;
};

async function refresh(options: AxiosRequestConfig<{}>): Promise<Result> {
  let primaryError: unknown;

  try {
    const result = await fetchFromWhatsAppWeb(options);
    cache = { ...result, ts: Date.now() };
    logger.info(`WhatsApp Web version ${result.version.join('.')} (source: whatsapp.com)`);
    return result;
  } catch (error) {
    primaryError = error;
    logger.warn(`fetchLatestWaWebVersion primary failed: ${(error as Error)?.message ?? error}`);
  }

  try {
    const result = await raceWithTimeout(baileysFallback(), HTTP_TIMEOUT_MS, 'baileys fallback timeout');
    cache = { version: result.version as WAVersion, isLatest: false, ts: Date.now() };
    logger.info(`WhatsApp Web version ${(result.version as WAVersion).join('.')} (source: baileys)`);
    return { version: result.version as WAVersion, isLatest: false };
  } catch (fallbackError) {
    logger.warn(`fetchLatestWaWebVersion fallback failed: ${(fallbackError as Error)?.message ?? fallbackError}`);
    const composite = new Error('Unable to fetch WhatsApp Web version: primary and fallback both failed');
    (composite as Error & { cause?: unknown }).cause = primaryError ?? fallbackError;
    throw composite;
  }
}

async function fetchFromWhatsAppWeb(options: AxiosRequestConfig<{}>): Promise<Result> {
  const { data } = await axios.get<string>('https://web.whatsapp.com/sw.js', {
    ...options,
    timeout: HTTP_TIMEOUT_MS,
    responseType: 'text',
  });
  const match = /\\?"client_revision\\?":\s*(\d+)/.exec(data);
  if (!match?.[1]) {
    throw new Error('client_revision not found in sw.js response');
  }
  const version: WAVersion = [2, 3000, Number(match[1])];
  return { version, isLatest: true };
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// --- test-only hooks (prefix __ marks them internal) ---
export const __resetFetchLatestWaWebVersionState = (): void => {
  cache = null;
  inflight = null;
  baileysFallback = fetchLatestBaileysVersion;
};

export const __setBaileysFallback = (fn: typeof fetchLatestBaileysVersion): void => {
  baileysFallback = fn;
};
```

- [ ] **Step 3.2: Run tests and verify all pass**

Run: `npm test`
Expected: `9 passed, 0 failed`. Press `Ctrl+C` when the watch prints the summary.

If any test fails, re-read the test body — the spec is the source of truth, the tests encode it. Fix the implementation, not the tests.

- [ ] **Step 3.3: Lint and typecheck**

Run: `npm run lint`
Expected: no errors.

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3.4: Commit the green implementation**

```bash
git add src/utils/fetchLatestWaWebVersion.ts
git commit -m "fix(utils): add timeout, cache, and hard-fail to fetchLatestWaWebVersion

- Primary axios.get now has timeout: 5000 and responseType: 'text'.
- Baileys fallback wrapped in Promise.race against 5 s timer.
- 6 h in-process cache with inflight dedupe.
- Both upstreams failing now throws a composite error instead of hanging.
"
```

---

## Task 4: Add `timeout` to the `proxyscrape` branch

Single-line change to close the last unbounded `axios.get` on the `/instance/connect` hot path.

**Files:**
- Modify: `src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts:609`

- [ ] **Step 4.1: Apply the edit**

Replace at line 609:

Before:
```ts
          const response = await axios.get(this.localProxy?.host);
```

After:
```ts
          const response = await axios.get(this.localProxy?.host, { timeout: 5_000 });
```

- [ ] **Step 4.2: Lint and typecheck**

Run: `npm run lint`
Expected: no errors.

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4.3: Commit**

```bash
git add src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts
git commit -m "fix(baileys): add 5s timeout to proxyscrape axios.get

Prevents /instance/connect from hanging when the proxyscrape host is
slow/unreachable. On timeout the existing catch disables the proxy and
the connect flow continues."
```

---

## Task 5: Manual verification

TDD covers the unit. Validate the integrated path on a running instance.

**Files:** none.

- [ ] **Step 5.1: Start the dev server**

Run: `npm run dev:server`
Expected: server boots on the configured port and logs `WhatsApp Web version x.y.z (source: whatsapp.com)` on the first connect attempt.

- [ ] **Step 5.2: Trigger `/instance/connect` twice in quick succession**

Using a test instance (`curl` or the manager UI):

```bash
time curl -sS -H "apikey: $APIKEY" \
  "http://localhost:8080/instance/connect/<instance-name>" | jq .
time curl -sS -H "apikey: $APIKEY" \
  "http://localhost:8080/instance/connect/<instance-name>" | jq .
```

Expected:
- First call: ≤6 s end-to-end.
- Second call: <2.5 s (dominated by the `delay(2000)` in the controller; no upstream HTTP because of the cache).
- Logs show `WhatsApp Web version …` exactly once across the two calls.

- [ ] **Step 5.3: Simulate upstream outage (optional, if the environment allows)**

Block `web.whatsapp.com` at the firewall or via `/etc/hosts`. Restart the server to clear the in-memory cache. Call `/instance/connect` once.

Expected:
- Within ≤10 s the client receives HTTP 500 with an error message mentioning "primary and fallback both failed".
- Server logs two `fetchLatestWaWebVersion … failed` warns.
- The frontend no longer hangs for 30 s.

- [ ] **Step 5.4: Revert any hosts/firewall changes** and restart the server.

- [ ] **Step 5.5: Final summary commit (docs)**

No additional code commit is required at this stage. If manual verification revealed anything to adjust, loop back to the relevant task.

---

## Self-review notes (resolved during authoring)

- **Spec coverage:** §4.1–§4.7, §5, §6, §7 of the spec all map to tasks above.
- **Placeholders:** none. Every step has full code or exact commands.
- **Type consistency:** `WAVersion` is imported from `baileys`; `Result = { version: WAVersion; isLatest: boolean }` is identical across tests, sketch, and implementation. `__setBaileysFallback` signature matches `typeof fetchLatestBaileysVersion` in both tests and source.
- **Path aliases:** implementation uses `@config/logger.config` (alias defined in `tsconfig.json`); tests use relative `../src/utils/…` to avoid depending on `tsconfig-paths` wiring in the tsx test entrypoint.
- **No new deps:** verified — harness uses `node:assert/strict` only; axios mock is a plain function replacement.
