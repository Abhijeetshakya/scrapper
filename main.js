import { Actor } from 'apify';
import {
  CheerioCrawler,
  PlaywrightCrawler,
  RequestQueue,
  Dataset,
  KeyValueStore,
  Log
} from 'crawlee';
import {
  buildSearchUrl,
  randomUserAgent
} from './utils.js';
import {
  createCheerioHandler,
  createPlaywrightHandler
} from './routes.js';

const log = new Log({ prefix: 'LinkedInJobsScraper' });

await Actor.init();

const input = await Actor.getInput();
if (!input?.keywords) {
  throw new Error('Input field "keywords" is required.');
}

// Set defaults
input.maxItems = input.maxItems ?? 200;
input.incrementalMode = input.incrementalMode ?? true;
input.datePosted = input.datePosted ?? 'any';
input.experienceLevel = input.experienceLevel ?? 'any';
input.employmentType = input.employmentType ?? 'any';
input.remote = input.remote ?? 'any';

// Use residential proxy by default; can be overridden by input
const proxyConfiguration = await Actor.createProxyConfiguration(input.proxyConfiguration || {
  useApifyProxy: true,
  apifyProxyGroups: ['RESIDENTIAL']
});

const requestQueue = await RequestQueue.open();
const kvStore = await KeyValueStore.open();

// Load cached job IDs and content hashes for incremental mode
const cacheKey = 'seenJobs_v1';
let cache = { jobIds: [], contentHashes: [] };
if (input.incrementalMode) {
  const stored = await kvStore.getValue(cacheKey);
  if (stored) cache = stored;
}
const seenJobIds = new Set(cache.jobIds || []);
const seenContentHashes = new Set(cache.contentHashes || []);

// Global state shared between handlers
const state = {
  pendingJobs: [],
  maxItemsReached: false,
  enqueuedJobIds: new Set(seenJobIds),
  enqueuedContentHashes: new Set(seenContentHashes),
  playwrightFallbackUrls: [],
  stats: {
    scraped: 0,
    skippedDuplicates: 0,
    errors: 0,
    captchas: 0,
    startTime: Date.now(),
    totalTime: 0,
    processedCount: 0
  }
};

/**
 * Queue a URL for Playwright fallback handling.
 * Used when Cheerio cannot parse a detail page.
 */
function enqueuePlaywrightFallback(url, userData) {
  if (!state.playwrightFallbackUrls.some(item => item.url === url)) {
    state.playwrightFallbackUrls.push({ url, userData });
  }
}

/**
 * Flush any remaining jobs in the pending batch to the Dataset.
 */
async function flushPendingJobs() {
  if (state.pendingJobs.length > 0) {
    await Dataset.pushData(state.pendingJobs);
    state.pendingJobs = [];
  }
}

// ------------------- CheerioCrawler (default path) -------------------
const cheerioCrawler = new CheerioCrawler({
  requestQueue,
  maxConcurrency: 15, // I/O-bound; autoscaler may adjust
  sameDomainDelaySecs: 2, // throttle to avoid blocks
  maxRequestRetries: 4, // exponential backoff handled by Crawlee
  useSessionPool: true,
  sessionPoolOptions: {
    maxPoolSize: 20,
    sessionOptions: {
      maxUsageCount: 10
    }
  },
  preNavigationHooks: [
    ({ session, request }) => {
      if (session) {
        const ua = randomUserAgent();
        session.userData.userAgent = ua;
        request.headers = {
          ...request.headers,
          'User-Agent': ua,
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        };
      }
      request.userData.startedAt = Date.now();
    }
  ],
  requestHandler: createCheerioHandler({
    input,
    seenJobIds,
    seenContentHashes,
    state,
    enqueuePlaywrightFallback
  }),
  failedRequestHandler: async ({ request, error, session }) => {
    log.error('Cheerio request failed', { url: request.url, error: error.message });
    state.stats.errors++;
    if (session) session.retire();
  },
  proxyConfiguration
});

// Enqueue initial search page
const initialUrl = buildSearchUrl(input, 0);
await requestQueue.addRequest({
  url: initialUrl,
  label: 'LIST',
  userData: { start: 0, page: 1 }
});

log.info('Starting CheerioCrawler...');
await cheerioCrawler.run();
await flushPendingJobs();
log.info('CheerioCrawler finished');

// ------------------- Playwright fallback for JS-rendered pages -------------------
if (state.playwrightFallbackUrls.length > 0) {
  log.info(`Escalating ${state.playwrightFallbackUrls.length} detail pages to Playwright`);

  // Clear any pending jobs that might have been left over (should be none)
  await flushPendingJobs();

  const playwrightCrawler = new PlaywrightCrawler({
    requestQueue,
    maxConcurrency: 5, // browser pages are expensive
    maxRequestRetries: 3,
    useSessionPool: true,
    sessionPoolOptions: {
      maxPoolSize: 10,
      maxUsageCount: 5
    },
    preNavigationHooks: [
      async ({ page, request, session }) => {
        if (session) {
          const ua = randomUserAgent();
          await page.setUserAgent(ua);
          session.userData.userAgent = ua;
        }
        request.userData.startedAt = Date.now();
      }
    ],
    requestHandler: createPlaywrightHandler({
      input,
      seenJobIds,
      seenContentHashes,
      state
    }),
    failedRequestHandler: async ({ request, error, session }) => {
      log.error('Playwright request failed', { url: request.url, error: error.message });
      state.stats.errors++;
      if (session) session.retire();
    },
    proxyConfiguration,
    launchContext: {
      launchOptions: {
        headless: true
      }
    }
  });

  // Enqueue fallback URLs with Playwright label
  for (const item of state.playwrightFallbackUrls) {
    await requestQueue.addRequest({
      url: item.url,
      label: 'DETAIL_PW',
      userData: item.userData
    });
  }

  log.info('Starting PlaywrightCrawler...');
  await playwrightCrawler.run();
  await flushPendingJobs();
  log.info('PlaywrightCrawler finished');
}

// ------------------- Save cache for incremental mode -------------------
if (input.incrementalMode) {
  const newCache = {
    jobIds: Array.from(seenJobIds),
    contentHashes: Array.from(seenContentHashes)
  };
  await kvStore.setValue(cacheKey, newCache);
  log.info(`Cache saved: ${newCache.jobIds.length} job IDs, ${newCache.contentHashes.length} content hashes`);
}

// ------------------- Final status -------------------
const elapsedSec = Math.round((Date.now() - state.stats.startTime) / 1000);
const avg = state.stats.scraped > 0 ? Math.round(state.stats.totalTime / state.stats.scraped) : 0;
const statusMsg = `Done: ${state.stats.scraped} jobs scraped, ${state.stats.skippedDuplicates} duplicates skipped, ${state.stats.errors} errors, ${state.stats.captchas} CAPTCHAs, avg ${avg}ms/job, ${elapsedSec}s total`;
await Actor.setStatusMessage(statusMsg);
log.info(statusMsg);

await Actor.exit();