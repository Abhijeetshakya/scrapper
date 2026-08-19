import crypto from 'crypto';

// Common skills to extract from job descriptions
const SKILLS_LIST = [
  'JavaScript', 'TypeScript', 'Python', 'Java', 'C++', 'C#', 'Ruby', 'Go', 'Rust',
  'SQL', 'NoSQL', 'MongoDB', 'PostgreSQL', 'MySQL', 'Redis',
  'React', 'Angular', 'Vue', 'Node.js', 'Express', 'Django', 'Flask', 'Spring',
  'AWS', 'Azure', 'GCP', 'Docker', 'Kubernetes', 'Terraform', 'CI/CD',
  'Machine Learning', 'Data Analysis', 'Data Science', 'TensorFlow', 'PyTorch',
  'Agile', 'Scrum', 'Project Management', 'Communication', 'Leadership'
];

// LinkedIn URL parameter mappings
const DATE_POSTED_PARAMS = {
  any: '',
  day: 'r86400',
  week: 'r604800',
  month: 'r2592000'
};

const EXPERIENCE_LEVEL_PARAMS = {
  any: '',
  internship: '1',
  entry: '2',
  associate: '3',
  'mid-senior': '4',
  director: '5',
  executive: '6'
};

const EMPLOYMENT_TYPE_PARAMS = {
  any: '',
  'full-time': 'F',
  'part-time': 'P',
  contract: 'C',
  temporary: 'T',
  internship: 'I'
};

const REMOTE_PARAMS = {
  any: '',
  'on-site': '1',
  remote: '2',
  hybrid: '3'
};

// Rotate user agents per session
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/121.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 Edg/119.0.0.0'
];

export function randomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/**
 * Normalize relative or absolute date strings to ISO date (YYYY-MM-DD).
 */
export function normalizePostedDate(dateText, scrapedAt = new Date()) {
  if (!dateText) return null;
  const text = dateText.toLowerCase().trim();
  const now = new Date(scrapedAt);

  // Absolute date string
  if (text.match(/^\d{4}-\d{2}-\d{2}/)) {
    return text.slice(0, 10);
  }

  // "Just now", "Today", "X hours ago"
  if (text.includes('just now') || text.includes('today') || text.includes('hour')) {
    return now.toISOString().split('T')[0];
  }

  // Relative patterns: "3 days ago", "2 weeks ago", "1 month ago", etc.
  const rel = text.match(/(\d+)\s+(minute|hour|day|week|month)s?\s+ago/);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = rel[2];
    switch (unit) {
      case 'minute': now.setMinutes(now.getMinutes() - n); break;
      case 'hour': now.setHours(now.getHours() - n); break;
      case 'day': now.setDate(now.getDate() - n); break;
      case 'week': now.setDate(now.getDate() - n * 7); break;
      case 'month': now.setMonth(now.getMonth() - n); break;
      default: return null;
    }
    return now.toISOString().split('T')[0];
  }

  // "30+ days ago"
  if (text.includes('30+ days ago')) {
    now.setDate(now.getDate() - 30);
    return now.toISOString().split('T')[0];
  }

  // Try to parse as a date string
  const parsed = new Date(dateText);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split('T')[0];
  }

  return null;
}

/**
 * Extract numeric LinkedIn job ID from various URL patterns.
 */
export function extractJobIdFromUrl(url) {
  if (!url) return null;
  const match = url.match(/\/jobs\/view\/(?:[^\?]*?-)?(\d+)/);
  if (match) return match[1];
  const match2 = url.match(/currentJobId=(\d+)/);
  if (match2) return match2[1];
  return null;
}

/**
 * Generate a stable content hash for title + company + location.
 */
export function contentHash(title, company, location) {
  const str = `${title}|${company}|${location}`.trim().toLowerCase();
  return crypto.createHash('sha1').update(str).digest('hex');
}

/**
 * Extract common skills from description text.
 */
export function extractSkills(text) {
  if (!text) return [];
  const lower = text.toLowerCase();
  return SKILLS_LIST.filter(skill => lower.includes(skill.toLowerCase()));
}

/**
 * Detect common LinkedIn block signals.
 */
export function detectBlock({ statusCode, title, bodyText }) {
  if (statusCode === 999 || statusCode === 429 || statusCode === 403) return true;
  const t = (title || '').toLowerCase();
  if (t.includes('login') || t.includes('captcha') || t.includes('security check') || t.includes('sign in')) return true;
  const b = (bodyText || '').toLowerCase();
  if (b.includes('captcha') || b.includes('unusual activity') || b.includes('verify you are human')) return true;
  return false;
}

/**
 * Build the LinkedIn guest jobs API URL (internal endpoint used by the frontend).
 * This returns HTML fragments, not JSON, but it's much faster than full rendering.
 */
export function buildSearchUrl(input, start = 0) {
  const params = new URLSearchParams();
  params.set('keywords', input.keywords || '');
  if (input.location) params.set('location', input.location);

  const tpr = DATE_POSTED_PARAMS[input.datePosted] || '';
  if (tpr) params.set('f_TPR', tpr);

  const e = EXPERIENCE_LEVEL_PARAMS[input.experienceLevel] || '';
  if (e) params.set('f_E', e);

  const jt = EMPLOYMENT_TYPE_PARAMS[input.employmentType] || '';
  if (jt) params.set('f_JT', jt);

  const wt = REMOTE_PARAMS[input.remote] || '';
  if (wt) params.set('f_WT', wt);

  params.set('start', String(start));
  return `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params.toString()}`;
}

/**
 * Parse a single job card from the listing page.
 */
export function parseListingCard($, cardEl) {
  const card = $(cardEl);
  const linkEl = card.find('a.base-card__full-link, a[href*="/jobs/view/"]').first();
  const href = linkEl.attr('href');
  const detailUrl = href ? new URL(href, 'https://www.linkedin.com').href : null;
  const jobId = extractJobIdFromUrl(detailUrl)
    || (card.attr('data-entity-urn')?.match(/jobPosting:(\d+)/)?.[1] || null);

  const title = card.find('.base-search-card__title, .job-card-list__title').first().text().trim()
    || linkEl.text().trim();
  const company = card.find('.base-search-card__subtitle, .job-card-container__company-name').first().text().trim();
  const location = card.find('.job-search-card__location, .base-search-card__metadata').first().text().trim();

  return { title, company, location, detailUrl, jobId };
}

/**
 * Extract job criteria items (employment type, seniority level, company size, etc.).
 */
function extractCriteria($) {
  const criteria = {};
  $('li.description__job-criteria-item').each((i, el) => {
    const subheader = $(el).find('h3.description__job-criteria-subheader').text().trim();
    const value = $(el).find('span.description__job-criteria-text').text().trim();
    if (subheader && value) criteria[subheader.toLowerCase()] = value;
  });
  return criteria;
}

function firstText($, selectors) {
  for (const sel of selectors) {
    const text = $(sel).first().text().trim();
    if (text) return text;
  }
  return '';
}

/**
 * Parse a job detail page using Cheerio.
 * Many LinkedIn detail pages are server-side rendered, so Cheerio is sufficient.
 */
export function parseDetailPage($, listingData = {}) {
  const criteria = extractCriteria($);

  const title = firstText($, ['h1.topcard__title', 'h1.top-card-layout__title', 'h1.jobs-unified-top-card__job-title']) || listingData.title || '';
  const company = firstText($, ['a.topcard__org-name-link', 'a.top-card-layout__company-link', 'a.jobs-unified-top-card__company-name']) || listingData.company || '';
  const location = firstText($, ['.topcard__flavor--bullet', '.top-card-layout__flavor--bullet', '.jobs-unified-top-card__bullet']) || listingData.location || '';
  const description = firstText($, ['.show-more-less-html__markup', '.description__text', '.jobs-description__content']) || '';
  const applicants = firstText($, ['.num-applicants__caption', '.jobs-unified-top-card__applicant-count']) || '';
  const salary = firstText($, ['[data-test-id="salary"]', '.salary', '.compensation__salary']) || '';
  const postedDateText = firstText($, ['span.posted-time-ago__text', '.jobs-unified-top-card__posted-date']) || '';
  const easyApply = $('button').filter((i, el) => $(el).text().includes('Easy Apply')).length > 0;

  return {
    title,
    company,
    location,
    description,
    applicants,
    salary,
    postedDateText,
    employmentType: criteria['employment type'] || '',
    seniorityLevel: criteria['seniority level'] || '',
    companySize: criteria['company size'] || '',
    industry: criteria['industries'] || criteria['industry'] || '',
    easyApply
  };
}

/**
 * Build the final job object that will be pushed to the Dataset.
 */
export function buildJobObject({
  title,
  company,
  location,
  description,
  employmentType,
  seniorityLevel,
  companySize,
  industry,
  applicants,
  salary,
  postedDateText,
  easyApply,
  jobId,
  url
}) {
  const postedDate = normalizePostedDate(postedDateText);
  const skills = extractSkills(description);

  return {
    jobTitle: title,
    companyName: company,
    companySize: companySize || null,
    companyIndustry: industry || null,
    location,
    employmentType: employmentType || null,
    seniorityLevel: seniorityLevel || null,
    postedDate,
    applicants: applicants || null,
    salary: salary || null,
    description,
    skills,
    isEasyApply: !!easyApply,
    directApplyUrl: easyApply ? null : url,
    jobId,
    url,
    scrapedAt: new Date().toISOString()
  };
}