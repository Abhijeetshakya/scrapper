import { Actor } from 'apify';
import { Dataset, Log } from 'crawlee';
import * as cheerio from 'cheerio';
import {
  buildJobObject,
  buildSearchUrl,
  contentHash,
  detectBlock,
  extractJobIdFromUrl,
  parseDetailPage,
  parseListingCard
} from './utils.js';

const log = new Log({ prefix: 'LinkedInJobsScraper' });

/**
 * Create the CheerioCrawler request handler.
 * Handles both listing pages (LIST) and HTML detail pages (DETAIL_HTML).
 */
export function createCheerioHandler({ input, seenJobIds, seenContentHashes, state, enqueuePlaywrightFallback }) {
  return async (context) => {
    const { request, response, $, session, enqueueLinks } = context;
    const label = request.userData.label;

    if (label === 'LIST') {
      await handleListingPage({ context, input, seenJobIds, seenContentHashes, state, enqueueLinks, log });
    } else if (label === 'DETAIL_HTML') {
      await handleDetailHtmlPage({ context, input, seenJobIds, seenContentHashes, state, enqueuePlaywrightFallback, log });
    }
  };
}

/**
 * Handle a listing page (search results).
 */
async function handleListingPage({ context, input, seenJobIds, seenContentHashes, state, enqueueLinks, log }) {
  const { request, response, $, session } = context;
  const statusCode = response?.statusCode ?? 200;
  const titleText = $('title').text();
  const bodyText = $('body').text().slice(0, 5000);

  if (detectBlock({ statusCode, title: titleText, bodyText })) {
    state.stats.captchas++;
    log.error('Block detected on listing page', { url: request.url, statusCode, title: titleText });
    if (session) session.retire();
    throw new Error('Blocked by LinkedIn on listing page');
  }

  const cards = $('li').filter((i, el) => {
    return $(el).find('a[href*="/jobs/view/"]').length > 0 || $(el).attr('data-entity-urn')?.includes('jobPosting');
  }).toArray();

  log.info(`Listing page parsed: ${cards.length} cards`, { url: request.url, start: request.userData.start });

  if (cards.length === 0) {
    log.warning('No job cards found on listing page; possible HTML change', { url: request.url });
    return;
  }

  const newJobs = [];
  for (const cardEl of cards) {
    if (state.maxItemsReached || state.stats.scraped >= input.maxItems) {
      state.maxItemsReached = true;
      break;
    }

    const listing = parseListingCard($, cardEl);
    if (!listing.detailUrl || !listing.jobId) continue;

    const hash = contentHash(listing.title, listing.company, listing.location);

    // Skip if seen in previous runs or already enqueued in this run
    if (state.enqueuedJobIds.has(listing.jobId) || state.enqueuedContentHashes.has(hash)) {
      state.stats.skippedDuplicates++;
      continue;
    }

    state.enqueuedJobIds.add(listing.jobId);
    state.enqueuedContentHashes.add(hash);
    newJobs.push(listing);
  }

  // Enqueue detail pages for new jobs
  for (const job of newJobs) {
    if (state.maxItemsReached || state.stats.scraped >= input.maxItems) {
      state.maxItemsReached = true;
      break;
    }
    await enqueueLinks({
      urls: [job.detailUrl],
      label: 'DETAIL_HTML',
      userData: {
        jobId: job.jobId,
        listing: { title: job.title, company: job.company, location: job.location }
      }
    });
  }

  // Determine next page using the internal guest API
  if (!state.maxItemsReached && state.stats.scraped < input.maxItems && cards.length >= 25) {
    const currentStart = request.userData.start || 0;
    const page = request.userData.page || 1;
    const maxListingPages = Math.ceil(input.maxItems / 25) + 2; // buffer to allow for duplicates

    if (page < maxListingPages) {
      const nextStart = currentStart + 25;
      const nextUrl = buildSearchUrl(input, nextStart);
      await enqueueLinks({
        urls: [nextUrl],
        label: 'LIST',
        userData: { start: nextStart, page: page + 1 }
      });
    }
  }
}

/**
 * Handle a job detail page using Cheerio (fast HTTP parsing).
 */
async function handleDetailHtmlPage({ context, input, seenJobIds, seenContentHashes, state, enqueuePlaywrightFallback, log }) {
  const { request, response, $, session } = context;
  const statusCode = response?.statusCode ?? 200;
  const titleText = $('title').text();
  const bodyText = $('body').text().slice(0, 5000);

  if (detectBlock({ statusCode, title: titleText, bodyText })) {
    state.stats.captchas++;
    log.error('Block detected on detail page', { url: request.url, statusCode, title: titleText });
    if (session) session.retire();
    throw new Error('Blocked by LinkedIn on detail page');
  }

  const listingData = request.userData.listing || {};
  const parsed = parseDetailPage($, listingData);

  // If critical title is missing, the page may require JS rendering or is a login wall
  if (!parsed.title) {
    log.warning('Detail page missing title; escalating to Playwright', { url: request.url });
    if (session) session.retire();
    enqueuePlaywrightFallback(request.url, request.userData);
    return;
  }

  const job = buildJobObject({
    ...listingData,
    ...parsed,
    jobId: request.userData.jobId || extractJobIdFromUrl(request.url),
    url: request.url
  });

  const hash = contentHash(job.jobTitle, job.companyName, job.location);

  // Deduplicate by job ID and content hash
  if (seenJobIds.has(job.jobId) || seenContentHashes.has(hash)) {
    state.stats.skippedDuplicates++;
    return;
  }

  if (state.stats.scraped >= input.maxItems) {
    state.maxItemsReached = true;
    return;
  }

  seenJobIds.add(job.jobId);
  seenContentHashes.add(hash);
  state.pendingJobs.push(job);
  state.stats.scraped++;
  state.stats.processedCount++;

  const duration = Date.now() - (request.userData.startedAt || Date.now());
  state.stats.totalTime += duration;

  // Batch write to Dataset
  if (state.pendingJobs.length >= 10) {
    await Dataset.pushData(state.pendingJobs.splice(0));
  }

  if (state.stats.scraped % 10 === 0) {
    const avg = state.stats.scraped > 0 ? Math.round(state.stats.totalTime / state.stats.scraped) : 0;
    await Actor.setStatusMessage(
      `${state.stats.scraped} jobs scraped, ${state.stats.skippedDuplicates} skipped, avg ${avg}ms/job`
    );
  }
}

/**
 * Create the PlaywrightCrawler request handler for pages that require JS rendering.
 * Used only as a fallback when Cheerio cannot parse the detail page.
 */
export function createPlaywrightHandler({ input, seenJobIds, seenContentHashes, state }) {
  return async (context) => {
    const { request, page, session } = context;
    const url = request.url;

    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 });
    } catch {
      log.warning('Playwright: domcontentloaded timeout', { url });
    }

    const html = await page.content();
    const $ = cheerio.load(html);
    const titleText = $('title').text();
    const bodyText = $('body').text().slice(0, 5000);

    if (detectBlock({ statusCode: 200, title: titleText, bodyText })) {
      state.stats.captchas++;
      log.error('Block detected on Playwright detail page', { url, title: titleText });
      if (session) session.retire();
      throw new Error('Blocked in Playwright');
    }

    const listingData = request.userData.listing || {};
    const parsed = parseDetailPage($, listingData);

    if (!parsed.title) {
      log.warning('Playwright detail page still missing title; skipping', { url });
      return;
    }

    const job = buildJobObject({
      ...listingData,
      ...parsed,
      jobId: request.userData.jobId || extractJobIdFromUrl(url),
      url
    });

    const hash = contentHash(job.jobTitle, job.companyName, job.location);

    if (seenJobIds.has(job.jobId) || seenContentHashes.has(hash)) {
      state.stats.skippedDuplicates++;
      return;
    }

    if (state.stats.scraped >= input.maxItems) {
      state.maxItemsReached = true;
      return;
    }

    seenJobIds.add(job.jobId);
    seenContentHashes.add(hash);
    state.pendingJobs.push(job);
    state.stats.scraped++;
    state.stats.processedCount++;

    const duration = Date.now() - (request.userData.startedAt || Date.now());
    state.stats.totalTime += duration;

    if (state.pendingJobs.length >= 10) {
      await Dataset.pushData(state.pendingJobs.splice(0));
    }
  };
}