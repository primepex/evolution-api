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
  assert.equal(result.isLatest, false);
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
    (error: Error & { cause?: unknown }) =>
      /primary and fallback both failed/.test(error.message) &&
      error.cause !== undefined,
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
  assert.ok(elapsed >= 4_800, `expected at least ~5 s, got ${elapsed} ms`);
});
