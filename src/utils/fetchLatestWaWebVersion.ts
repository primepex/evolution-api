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
    const version = result.version as WAVersion;
    cache = { version, isLatest: false, ts: Date.now() };
    logger.info(`WhatsApp Web version ${version.join('.')} (source: baileys)`);
    return { version, isLatest: false };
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
  // Matches both `"client_revision":N` and `\"client_revision\":N` (escaped JSON embedded in minified sw.js).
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
