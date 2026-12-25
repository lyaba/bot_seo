// Independent Google runner. The Yandex entry point and profiles are never imported.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const path = require('path');
const fs = require('fs');
const proxies = require('./proxies');
const { normalizeIp, openIpProfileSession } = require('./ip-profile');
const { runBoundedWarmVisit } = require('./warmup-guard');
const { limitWarmupTraffic } = require('./warmup-traffic');
const { isNavigationContextError } = require('./captcha-state');
const { solveGoogleImages } = require('./google-vision');
const { prepareSiteBrowsing, collectVisibleInternalLinks, openInternalLink, pageKey, readScrollState } = require('./site-navigation');
const { matchesTarget, failedVisit, arrivalResult, followSearchLink, formatVisitSummary } = require('./visit-result');

puppeteer.use(StealthPlugin());
const GOOGLE_ROOT = path.join(__dirname, '.profiles', 'google');
const ARTIFACTS = path.join(GOOGLE_ROOT, 'artifacts');
// Google can render result headings outside the older #rso/#main containers.
const GOOGLE_RESULTS = 'a:has(h3), a:has(h2), a:has([role="heading"]), h3 a[href], h2 a[href], [role="heading"] a[href], a:has(.BNeawe.vvjwJb)';
const GOOGLE_CLICKABLE_LINKS = 'a[href], [role="link"][href], [role="link"][data-href], [role="link"][data-url]';
const GOOGLE_ADS = '#tads, #bottomads, [data-text-ad], [data-ad-slot], [data-ta-slot], [data-agch], [data-pcu]';

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function rand(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

function safeFilePart(value) {
  return String(value || 'unknown').replace(/[^a-z0-9а-яё._-]+/giu, '_').replace(/^_+|_+$/g, '');
}

const DESKTOP_VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1680, height: 1050 },
  { width: 1536, height: 864 },
  { width: 1440, height: 900 },
  { width: 1366, height: 768 }
];

const DESKTOP_UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
];

const MOBILE_VIEWPORTS = [
  { width: 390, height: 844, deviceScaleFactor: 3 },    // iPhone 12/13/14
  { width: 393, height: 852, deviceScaleFactor: 3 },    // iPhone 14/15 Pro
  { width: 360, height: 800, deviceScaleFactor: 3 },    // Samsung Galaxy S21
  { width: 412, height: 915, deviceScaleFactor: 2.6 }   // Pixel 7
];

const MOBILE_UAS = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36'
];

function pickViewport(device) {
  if (device === 'mobile') {
    return { ...MOBILE_VIEWPORTS[Math.floor(Math.random() * MOBILE_VIEWPORTS.length)], isMobile: true, hasTouch: true };
  }
  const vp = DESKTOP_VIEWPORTS[Math.floor(Math.random() * DESKTOP_VIEWPORTS.length)];
  return { ...vp, deviceScaleFactor: Math.random() < 0.25 ? 2 : 1 };
}

// ─── Manual anti-detect patches ──────────────────────────
// Additional device properties are applied on top of the
// plugin; they only mask automation tells, they do not change site behaviour.
function buildStealthInitScript() {
  return () => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch {}
    try { Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 }); } catch {}
    try { Object.defineProperty(navigator, 'languages', { get: () => ['ru-RU', 'ru', 'en-US', 'en'] }); } catch {}
    try {
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      Object.defineProperty(navigator, 'mimeTypes', { get: () => [1, 2] });
    } catch {}
    try { window.chrome = window.chrome || { runtime: {} }; } catch {}
    try {
      const origQuery = (window.navigator && navigator.permissions && navigator.permissions.query)
        ? navigator.permissions.query.bind(navigator.permissions) : null;
      if (origQuery) {
        navigator.permissions.query = (p) => (p && p.name === 'notifications')
          ? Promise.resolve({ state: Notification.permission })
          : origQuery(p);
      }
    } catch {}
    try {
      const getParameter = WebGLRenderingContext.prototype.getParameter;
      WebGLRenderingContext.prototype.getParameter = function (p) {
        if (p === 37445) return 'Intel Inc.';
        if (p === 37446) return 'Intel Iris OpenGL Engine';
        return getParameter.call(this, p);
      };
    } catch {}
  };
}

/**
 * Apply per-session human traits: realistic viewport, matching User-Agent,
 * Moscow timezone (matches the ru locale and RU proxy IP), and the manual
 * anti-detect patches on top of the stealth plugin.
 */
async function humanizePage(page, device = 'desktop') {
  await page.setViewport(pickViewport(device));
  const pool = device === 'mobile' ? MOBILE_UAS : DESKTOP_UAS;
  await page.setUserAgent(pool[Math.floor(Math.random() * pool.length)]);
  try { await page.emulateTimezone('Europe/Moscow'); } catch {}
  try { await page.evaluateOnNewDocument(buildStealthInitScript()); } catch {}
}

function redactSensitive(value, secrets = []) {
  secrets = [...secrets, proxies?.[0]?.username, proxies?.[0]?.password];
  let text = String(value || '');
  for (const secret of secrets) {
    if (secret) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  return text
    .replace(/(https?:\/\/)([^:@\s]+):([^@\s]+)@/g, '$1[REDACTED]@')
    .replace(/(proxy(?:Login|Password|_login|_password)?["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1[REDACTED]')
    .replace(/(["']token["']\s*:\s*["'])[^"']+(["'])/gi, '$1[REDACTED]$2');
}

const QUERIES_PER_PROXY_SESSION = Number(setting('QUERIES_PER_PROXY_SESSION') || 4);
const PROXY_ROTATION_CHECK_ATTEMPTS = Number(setting('PROXY_ROTATION_CHECK_ATTEMPTS') || 12);
const PROXY_ROTATION_WAIT_MS = Number(setting('PROXY_ROTATION_WAIT_MS') || 30000);
const PROXY_IP_CHECK_ATTEMPTS = Number(setting('PROXY_IP_CHECK_ATTEMPTS') || 3);
const PROXY_IP_CHECK_TIMEOUT_MS = Number(setting('PROXY_IP_CHECK_TIMEOUT_MS') || 20000);
const PROXY_IP_CHECK_RETRY_WAIT_MS = Number(setting('PROXY_IP_CHECK_RETRY_WAIT_MS') || 8000);
const PROXY_SESSION_START_MAX_MS = Number(setting('PROXY_SESSION_START_MAX_MS') || 180000);
const BROWSER_LAUNCH_TIMEOUT_MS = Number(setting('BROWSER_LAUNCH_TIMEOUT_MS') || 45000);
const PROXY_SESSION_RETRY_WAIT_MS = Number(setting('PROXY_SESSION_RETRY_WAIT_MS') || 300000);

function getPrimaryProxy() {
  const proxy = proxies && proxies[0];
  if (!proxy || !proxy.host || !proxy.port) {
    throw new Error('Proxy config is incomplete. Check bot-haibo/proxies.js: host and port are required.');
  }
  return proxy;
}

async function authenticateIfNeeded(page, proxyAuth) {
  if (proxyAuth && proxyAuth.username && proxyAuth.password) {
    await page.authenticate({
      username: proxyAuth.username,
      password: proxyAuth.password,
    });
  }
}

async function touchSwipe(page, fromX, fromY, toX, toY, steps = 6) {
  let touch;
  let failure;
  let stage = 'touchStart';
  try {
    touch = await page.touchscreen.touchStart(fromX, fromY);
    stage = 'touchMove';
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await touch.move(fromX + (toX - fromX) * t, fromY + (toY - fromY) * t);
      await sleep(rand(16, 48));
    }
    stage = 'touchEnd';
    await touch.end();
    touch = null;
    return true;
  } catch (error) {
    failure = error;
    console.log(`  Touch swipe failed at ${stage} (${error.name || 'Error'}): ${redactSensitive(error.message)}`);
  } finally {
    if (touch) await touch.end().catch(() => {});
  }
  if (failure?.name !== 'ProtocolError' || page.isClosed()) return false;

  // Recover a desynchronised touch sequence through an independent CDP
  // session. Keep native touch events; do not substitute JS scrolling.
  let client;
  try {
    client = await page.createCDPSession();
    stage = 'touchCancel';
    try {
      await client.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    } catch (error) {
      // Cleanup may already have ended the failed gesture. Chromium rejects
      // cancellation when no touch is active; that state is safe to restart.
      if (!/Must send a TouchStart first/i.test(error.message || '')) throw error;
    }
    stage = 'enableTouch';
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const point = (x, y) => [{ x: Math.round(x), y: Math.round(y), id: 0, radiusX: 1, radiusY: 1, force: 0.5 }];
    stage = 'touchStart';
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(fromX, fromY) });
    stage = 'touchMove';
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(fromX + (toX - fromX) * t, fromY + (toY - fromY) * t) });
      await sleep(rand(16, 48));
    }
    stage = 'touchEnd';
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    console.log('  Touch swipe recovered with a fresh touch sequence');
    return true;
  } catch (error) {
    console.log(`  Touch recovery failed at ${stage} (${error.name || 'Error'}): ${redactSensitive(error.message)}`);
    return false;
  } finally {
    if (client) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
      await client.detach().catch(() => {});
    }
  }
}

/**
 * Ambient hand activity. Desktop: bezier-ish mouse moves.
 * Mobile: NO mouse events (phones have none) — occasional light swipes.
 */
async function humanActivity(page, device = 'desktop') {
  if (device === 'mobile') {
    if (Math.random() < 0.5) {
      const vp = page.viewport();
      const w = (vp && vp.width) || 390;
      const h = (vp && vp.height) || 844;
      const x = rand(w * 0.25, w * 0.75);
      await touchSwipe(page, x, rand(h * 0.45, h * 0.6), x + rand(-40, 40), rand(h * 0.5, h * 0.75), rand(5, 9));
      await sleep(rand(300, 900));
    }
    return;
  }
  await humanMouse(page);
}

async function humanMouse(page) {
  for (let i = 0; i < rand(4, 7); i++) {
    await page.mouse.move(rand(50, 1200), rand(80, 700), { steps: rand(8, 20) });
    await sleep(rand(200, 800));
  }
}

async function scrollToBottom(page, device = 'desktop') {
  if (device === 'mobile') {
    // Inertial touch swipes: fast flick, decelerating tail
    for (let i = 0; i < rand(3, 6); i++) {
      const vp = page.viewport();
      const w = (vp && vp.width) || 390;
      const h = (vp && vp.height) || 844;
      const startX = rand(w * 0.3, w * 0.7);
      const ok = await touchSwipe(page, startX, rand(h * 0.7, h * 0.85), startX + rand(-30, 30), rand(h * 0.25, h * 0.4), rand(6, 10));
      if (!ok) {
        console.log('  Mobile scrolling stopped: touch input could not be recovered');
        break;
      }
      await sleep(rand(300, 700));
      const state = await readScrollState(page, { x: startX, y: h * 0.55 });
      if (state.atBottom) break;
    }
    return;
  }
  // Bound reading even on infinite-scroll pages; use browser wheel events.
  const viewport = page.viewport() || { width: 1200, height: 800 };
  await page.mouse.move(viewport.width * 0.5, viewport.height * 0.55, { steps: 5 });
  for (let i = 0; i < 16; i++) {
    const before = await readScrollState(page);
    const height = page.viewport()?.height || 800;
    await page.mouse.wheel({ deltaY: rand(height * 0.45, height * 0.8) });
    await sleep(rand(300, 700));
    const state = await readScrollState(page);
    if (state.atBottom || state.top === before.top) break;
  }
}

const TRANSIENT_NET_ERRORS = /ERR_TUNNEL_CONNECTION_FAILED|ERR_CONNECTION_(RESET|CLOSED|TIMED_OUT)|ERR_NETWORK_CHANGED|ERR_PROXY_CONNECTION_FAILED|TimeoutError|Navigation timeout|Navigation failed because browser has disconnected/i;

async function gotoWithRetry(page, url, options = {}, attempts = 3) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await page.goto(url, options);
    } catch (e) {
      lastErr = e;
      const msg = redactSensitive(e && e.message ? e.message : String(e));
      if (!TRANSIENT_NET_ERRORS.test(msg)) throw e;
      const action = i < attempts ? 'retrying navigation...' : 'giving up on this navigation.';
      console.log(`  Nav attempt ${i}/${attempts} failed (${msg.split('\n')[0].substring(0, 90)}), ${action}`);
      if (i < attempts) await sleep(rand(6000, 12000));
    }
  }
  if (lastErr) lastErr.transientNetworkFailure = true;
  throw lastErr;
}

const PROJECTS = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'projects.json'), 'utf8')
);

/**
 * Parse CLI and resolve the active project.
 *   --project <name> / -p <name>   pick a project from projects.json
 *                                  (defaults to the first entry)
 *   remaining args                  ad-hoc query overrides
 */
function resolveCli(argv = process.argv.slice(2)) {
  let projectName = null;
  const queries = [];

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project' || argv[i] === '-p') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('Missing project name after --project/-p');
      projectName = argv[i + 1];
      i++;
    } else {
      queries.push(argv[i]);
    }
  }

  if (!projectName) projectName = Object.keys(PROJECTS)[0];
  const project = PROJECTS[projectName];

  if (!project || !project.targetDomain) {
    console.error(`Unknown project "${projectName}". Available: ${Object.keys(PROJECTS).join(', ')}`);
    throw new Error('Unknown project');
  }

  return {
    projectName,
    targetDomain: project.targetDomain,
    // Device fingerprint mode: 'mobile' (default — matches mobile-operator
    // proxies like geonix) or 'desktop' (for ISP/office proxies).
    device: project.device === 'desktop' ? 'desktop' : 'mobile',
    queries: queries.length ? queries : (project.googleQueries || project.queries || [])
  };
}


function setting(name) {
  return process.env[`GOOGLE_${name}`] ?? process.env[`HAIBO_${name}`];
}

function googleHost(hostname) {
  return /^(?:www\.)?google\.(?:com|ru)$/.test(hostname);
}

function searchUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && googleHost(url.hostname) && /^\/search\/?$/.test(url.pathname) ? url : null;
  } catch { return null; }
}

function resultsPageUrl(base, pageNumber) {
  const url = searchUrl(base);
  if (!url || !Number.isInteger(pageNumber) || pageNumber < 1) throw new Error('Invalid Google pagination request');
  url.searchParams.set('start', String((pageNumber - 1) * 10));
  url.searchParams.delete('num');
  url.hash = '';
  return url.href;
}

function resultDestination(href) {
  try {
    const url = new URL(href);
    if (!/^https?:$/.test(url.protocol)) return '';
    if (!googleHost(url.hostname)) return url.href;
    if (!['/url', '/goto'].includes(url.pathname)) return '';
    for (const name of ['url', 'q']) {
      try {
        const destination = new URL(url.searchParams.get(name));
        if (/^https?:$/.test(destination.protocol) && !googleHost(destination.hostname)) return destination.href;
      } catch { /* A q parameter can be search text while url holds the link. */ }
    }
    return '';
  } catch { return ''; }
}

// Opaque Google redirects must be opened through their real result link.
// Only the displayed citation/URL identifies the site; snippet mentions do not.
function opaqueResultMatches(href, displayedUrls, targetDomain) {
  try {
    const url = new URL(href);
    if (!googleHost(url.hostname) || !['/url', '/goto'].includes(url.pathname) || resultDestination(href)) return false;
    const token = url.searchParams.get('url') || url.searchParams.get('q') || '';
    if (!token || /^[a-z][a-z0-9+.-]*:/i.test(token)) return false;
    return displayedUrls.some(text => {
      const match = String(text).trim().match(/^(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?=[:/\s›»]|$)/u);
      return match && matchesTarget('https://' + match[1] + '/', targetDomain);
    });
  } catch { return false; }
}

function isCaptchaPage(value) {
  try {
    const url = new URL(value);
    return googleHost(url.hostname) && /^\/sorry(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}

// Retry document reads only. Sending a search/click twice could repeat a visit.
async function withGoogleDocument(page, stage, operation, { timeoutMs = 10000, maxAttempts = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) throw new Error(`Google ${stage}: page closed`);
    try {
      const ready = await page.waitForFunction(() => document.readyState !== 'loading', {
        timeout: Math.max(1, deadline - Date.now()),
      });
      await ready.dispose();
      return await operation();
    } catch (error) {
      if (!isNavigationContextError(error)) throw error;
      lastError = error;
      if (attempt === maxAttempts || Date.now() >= deadline) break;
      console.log(`Google ${stage}: document changed during navigation; waiting and checking again (${attempt}/${maxAttempts}).`);
      await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
    }
  }
  throw new Error(`Google ${stage}: document kept changing during navigation`, { cause: lastError });
}

async function hasGoogleChallenge(page) {
  return withGoogleDocument(page, 'CAPTCHA check', () => isCaptchaPage(page.url()) || page.evaluate(() => [...document.querySelectorAll(
    '#captcha-form, form[action*="/sorry/"], #recaptcha, iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]'
  )].some(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible';
  })));
}

async function handleConsent(page, device) {
  return withGoogleDocument(page, 'consent check', () => handleConsentDocument(page, device));
}

async function handleConsentDocument(page, device) {
  // Limit consent actions to Google. Prefer the explicit rejection button.
  const url = new URL(page.url());
  if (!googleHost(url.hostname) && url.hostname !== 'consent.google.com' && url.hostname !== 'consent.google.ru') return;
  const buttons = await page.$$('button, input[type="submit"]');
  try {
    for (const button of buttons) {
      const matches = await button.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /^(reject all|отклонить все|отклонить всё)$/i.test(
          (el.innerText || el.value || el.getAttribute('aria-label') || '').trim());
      });
      if (!matches) continue;
      const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
      try {
        if (device === 'mobile') await button.tap(); else await button.click();
      } finally { await navigation; }
      return;
    }
  } finally { await Promise.all(buttons.map(button => button.dispose().catch(() => {}))); }
}

function checkboxWaitMs() {
  const configured = Number(process.env.GOOGLE_CHECKBOX_WAIT_MS ?? 60000);
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 300000) : 60000;
}

async function googleCheckboxExpired(page) {
  if (page.isClosed()) return false;
  const sourceUrl = page.url();
  for (const frame of page.frames()) {
    let url;
    try { url = new URL(frame.url()); } catch { continue; }
    if (url.protocol !== 'https:' || !/^(?:www\.)?(?:google\.com|recaptcha\.net)$/.test(url.hostname) ||
      !/^\/recaptcha\/(?:api2|enterprise)\/anchor$/.test(url.pathname)) continue;
    let owner;
    try {
      owner = await frame.frameElement();
      if (!owner) continue;
      if (!await owner.isVisible()) continue;
      if (await frame.evaluate(() => {
        const checkbox = document.querySelector('#recaptcha-anchor');
        return checkbox && checkbox.getAttribute('aria-checked') !== 'true' &&
          /verification (?:has )?expired|verification timed out|время проверки истекло|срок(?: действия)? проверки ист[её]к/i.test(document.body?.innerText || '');
      })) return true;
    } catch (error) {
      const documentReplaced = page.url() !== sourceUrl || frame.detached || isNavigationContextError(error) ||
        /Frame with the given id was not found|Node with given id does not belong to the document|Could not find node with given id|No node with given id found/i.test(error.message || '');
      if (!documentReplaced) throw error;
    } finally { if (owner) await owner.dispose().catch(() => {}); }
  }
  return false;
}

async function tryClickGoogleCheckbox(page, device, { timeoutMs = checkboxWaitMs(), quiet = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  if (!quiet && timeoutMs > 0) console.log(`Google CAPTCHA: waiting up to ${Math.round(timeoutMs / 1000)}s for the checkbox widget to load.`);
  do {
    if (page.isClosed()) return 'page-closed';
    if (!await hasGoogleChallenge(page)) return 'cleared';
    for (const frame of page.frames()) {
      let url;
      try { url = new URL(frame.url()); } catch { continue; }
      if (url.protocol !== 'https:' || !/^(?:www\.)?(?:google\.com|recaptcha\.net)$/.test(url.hostname) ||
        !/^\/recaptcha\/(?:api2|enterprise)\/anchor$/.test(url.pathname)) continue;
      let checkbox;
      let inputStarted = false;
      try {
        const owner = await frame.frameElement();
        try {
          if (!await owner.isVisible()) continue;
        } finally { await owner.dispose(); }
        if (await frame.evaluate(() => document.readyState === 'loading')) continue;
        checkbox = await frame.$('#recaptcha-anchor');
        if (!checkbox) continue;
        const state = await checkbox.evaluate(el => {
          const r = el.getBoundingClientRect();
          return { checked: el.getAttribute('aria-checked') === 'true',
            available: el.getAttribute('role') === 'checkbox' && el.getAttribute('aria-disabled') !== 'true' &&
              r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible' };
        });
        if (state.checked) return 'already-checked';
        if (!state.available) continue;
        await page.bringToFront();
        await checkbox.scrollIntoView();
        await sleep(200);
        // Native input inside the widget iframe, including mobile touch events.
        inputStarted = true;
        if (device === 'mobile') await checkbox.tap(); else await checkbox.click();
        console.log('Google CAPTCHA: clicked "I am not a robot" checkbox.');
        return 'clicked';
      } catch (error) {
        // A frame can be replaced while loading before any input was sent.
        // Keep looking in that case; do not retry an input with unknown outcome.
        if (!inputStarted) continue;
        if (isNavigationContextError(error)) return 'navigating';
        console.log(`Google CAPTCHA checkbox: ${redactSensitive(error.message)}`);
        // Do not send a second click when the first input's outcome is unknown.
        return 'click-failed';
      } finally { if (checkbox) await checkbox.dispose().catch(() => {}); }
    }
    if (Date.now() >= deadline) break;
    await sleep(200);
  } while (Date.now() < deadline);
  if (!quiet) console.log('Google CAPTCHA: checkbox has not loaded yet; will keep checking during manual waiting.');
  return 'not-found';
}

async function waitForGoogle(page, device) {
  await handleConsent(page, device);
  if (!await hasGoogleChallenge(page)) return true;
  if (process.env.GOOGLE_CAPTCHA_MANUAL_ONLY === '1') {
    console.log('Google CAPTCHA: manual-only test; complete verification in the browser (up to 10 minutes).');
    const deadline = Date.now() + 600000;
    while (!page.isClosed() && Date.now() < deadline) {
      await sleep(1000);
      if (!await hasGoogleChallenge(page)) {
        console.log('Google CAPTCHA cleared manually; continuing search.');
        return true;
      }
    }
    return false;
  }
  let checkbox = await tryClickGoogleCheckbox(page, device);
  if (checkbox === 'page-closed') return false;
  if (checkbox === 'cleared') return true;
  let expirationRetries = 0;
  let expirationLimitReported = false;
  const finishAutomaticVerification = async status => {
    if (['clicked', 'already-checked', 'navigating'].includes(status)) {
      const deadline = Date.now() + 5000;
      do {
        if (page.isClosed()) return false;
        if (!await hasGoogleChallenge(page)) {
          console.log('Google CAPTCHA cleared after checkbox; continuing search.');
          return true;
        }
        if (await googleCheckboxExpired(page)) return false;
        await sleep(250);
      } while (Date.now() < deadline);
    }
    if (await googleCheckboxExpired(page)) return false;
    const vision = await solveGoogleImages(page, device, {
      isCleared: async () => !await hasGoogleChallenge(page), isExpired: () => googleCheckboxExpired(page), sleep,
    });
    if (vision.cleared) {
      console.log('Google CAPTCHA cleared; continuing search after DGX verification.');
      return true;
    }
    return false;
  };
  const recoverExpiredVerification = async () => {
    if (!await googleCheckboxExpired(page)) return false;
    if (expirationRetries >= 1) {
      if (!expirationLimitReported) console.log('Google CAPTCHA: verification expired again; automatic restart limit reached, waiting for manual verification.');
      expirationLimitReported = true;
      return false;
    }
    expirationRetries++;
    console.log('Google CAPTCHA: Google verification expired; starting one fresh checkbox attempt (1/1).');
    checkbox = await tryClickGoogleCheckbox(page, device);
    if (checkbox === 'cleared') return true;
    if (checkbox === 'page-closed' || checkbox === 'not-found') return false;
    // Allow the old error message to disappear after the new click.
    const until = Date.now() + 3000;
    while (!page.isClosed() && await googleCheckboxExpired(page) && Date.now() < until) await sleep(200);
    return finishAutomaticVerification(checkbox);
  };
  if (checkbox !== 'not-found' && await finishAutomaticVerification(checkbox)) return true;
  if (await recoverExpiredVerification()) return true;
  if (/^(1|true|yes|on)$/i.test(String(setting('HEADLESS') || ''))) {
    console.log('Google CAPTCHA: manual confirmation needs a visible browser; query marked FAIL.');
    return false;
  }
  const configured = Number(process.env.GOOGLE_CAPTCHA_WAIT_MS ?? 180000);
  const timeout = Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 600000) : 180000;
  console.log(checkbox === 'not-found'
    ? `Google CAPTCHA: widget still loading; watching for a late checkbox for ${Math.round(timeout / 1000)}s.`
    : `Google CAPTCHA: further verification needs manual completion within ${Math.round(timeout / 1000)}s. Yandex solver is not used.`);
  let deadline = Date.now() + timeout;
  const interactionKey = '__googleManualVerificationActivity';
  while (!page.isClosed() && Date.now() < deadline) {
    await sleep(1000);
    try {
      if (!await hasGoogleChallenge(page)) {
        console.log('Google CAPTCHA cleared manually; continuing search.');
        return true;
      }
      if (await googleCheckboxExpired(page)) {
        const before = expirationRetries;
        if (await recoverExpiredVerification()) return true;
        if (expirationRetries > before) deadline = Date.now() + timeout;
      }
      if (checkbox === 'not-found') {
        const latest = await tryClickGoogleCheckbox(page, device, { timeoutMs: 0, quiet: true });
        if (latest === 'page-closed') return false;
        if (latest === 'cleared') return true;
        if (latest !== 'not-found') {
          checkbox = latest;
          console.log('Google CAPTCHA: late checkbox loaded; resuming automatic verification.');
          if (await finishAutomaticVerification(checkbox)) return true;
          // Give the user the full idle window after automatic processing.
          deadline = Date.now() + timeout;
        }
      }
      // Keep waiting while the user is actively solving an image challenge.
      for (const frame of page.frames()) {
        if (!/\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)(?:\?|$)/.test(frame.url())) continue;
        const lastActivity = await frame.evaluate(key => {
          if (!window[key]) {
            window[key] = { last: 0 };
            for (const event of ['pointerdown', 'touchstart', 'keydown']) {
              document.addEventListener(event, e => { if (e.isTrusted) window[key].last = Date.now(); }, { passive: true, capture: true });
            }
          }
          return window[key].last;
        }, interactionKey);
        if (lastActivity > 0) deadline = Math.max(deadline, lastActivity + timeout);
      }
    } catch (error) {
      if (!isNavigationContextError(error)) throw error;
    }
  }
  console.log(page.isClosed() ? 'Google CAPTCHA: page closed during verification.' : 'Google CAPTCHA: manual verification timed out without detected clearance.');
  return false;
}

async function readSearchPage(page) {
  const state = await withGoogleDocument(page, 'results read', () => page.evaluate(({ selector, ads }) => {
    const visible = el => {
      let r = el.getBoundingClientRect();
      if (!r.width || !r.height) {
        const range = document.createRange();
        range.selectNodeContents(el);
        r = range.getBoundingClientRect();
        range.detach();
      }
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible';
    };
    const links = [...document.querySelectorAll(selector)]
      .filter(el => (visible(el) || [...el.querySelectorAll('h2,h3,[role="heading"]')].some(visible)) && !el.closest(ads))
      .map(el => el.href);
    const headings = [...document.querySelectorAll('h2,h3,[role="heading"]')]
      .filter(el => visible(el) && !el.closest(`${ads},nav,header,footer,[role="navigation"]`))
      .map(el => el.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
    return { url: location.href, ready: document.readyState,
      links, headings, headingCount: headings.length, candidateCount: document.querySelectorAll(selector).length,
      challenge: [...document.querySelectorAll('#captcha-form, #recaptcha, form[action*="/sorry/"]')].some(visible) };
  }, { selector: GOOGLE_RESULTS, ads: GOOGLE_ADS }));
  const links = [...new Set(state.links.map(resultDestination).filter(Boolean))].sort();
  const textSignature = [...new Set(state.headings)].sort().join('\n');
  delete state.links;
  delete state.headings;
  return { ...state, signature: links.length ? links.join('\n') : (textSignature ? `headings:\n${textSignature}` : ''),
    evidence: links.length ? 'links' : (textSignature ? 'headings' : 'none'), resultCount: links.length };
}

function normalizedQuery(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('ru') : '';
}

function searchPageProblems(state, pageNumber, query) {
  const url = searchUrl(state?.url);
  const start = url?.searchParams.get('start') ?? '0';
  const problems = [];
  if (!url) problems.push('not-search-url');
  if (!/^\d+$/.test(start) || Number(start) !== (pageNumber - 1) * 10) problems.push('wrong-page-offset');
  if (!normalizedQuery(query) || normalizedQuery(url?.searchParams.get('q')) !== normalizedQuery(query)) problems.push('query-mismatch');
  if (state?.ready === 'loading') problems.push('document-loading');
  if (state?.challenge || isCaptchaPage(state?.url || '')) problems.push('visible-captcha');
  if (!state?.signature) problems.push('no-organic-links');
  return problems;
}

function confirmedSearchPage(state, pageNumber, query) {
  return searchPageProblems(state, pageNumber, query).length === 0;
}

async function waitForSearchResults(page, pageNumber, query, { timeoutMs = 30000, pollMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state;
  do {
    state = await readSearchPage(page);
    if (confirmedSearchPage(state, pageNumber, query)) return { ok: true, state };
    if (state.challenge || isCaptchaPage(state.url)) break;
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  } while (!page.isClosed() && Date.now() < deadline);
  return { ok: false, state, problems: searchPageProblems(state, pageNumber, query) };
}

async function waitForGoogleLanding(page, query, { timeoutMs = 10000, pollMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (page.isClosed()) return null;
    try {
      const state = await page.evaluate(() => ({ url: location.href, documentUrl: document.documentURI,
        ready: document.readyState, hasBody: !!document.body?.childElementCount,
        continuation: document.querySelector('input[name="continue"]')?.value || '' }));
      if (state.ready !== 'loading' && state.hasBody && /^https:\/\//.test(state.documentUrl)) {
        const search = searchUrl(state.url);
        if (search && normalizedQuery(search.searchParams.get('q')) === normalizedQuery(query)) return { kind: 'search' };
        if (isCaptchaPage(state.url)) {
          const candidates = [new URL(state.url).searchParams.get('continue'), state.continuation];
          if (candidates.some(value => {
            const next = searchUrl(value);
            return next && normalizedQuery(next.searchParams.get('q')) === normalizedQuery(query);
          })) return { kind: 'captcha' };
        }
      }
    } catch (error) {
      if (page.isClosed()) return null;
      if (!isNavigationContextError(error)) throw error;
    }
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  } while (Date.now() < deadline);
  return null;
}

async function openGoogleSearch(page, url, query, {
  attempts = 2, settleMs = 10000,
  navigate = (tab, href) => gotoWithRetry(tab, href, { waitUntil: 'domcontentloaded', timeout: 45000 }),
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await navigate(page, url); }
    catch (error) {
      if (!/net::ERR_ABORTED\b/.test(error.message || '')) throw error;
      lastError = error;
      console.log(`Google search navigation was cancelled (${attempt}/${attempts}); waiting for the active document.`);
      const landing = await waitForGoogleLanding(page, query, { timeoutMs: settleMs });
      if (landing) {
        console.log(`Google ${landing.kind} document is loaded for this query; continuing without another search navigation.`);
        return null;
      }
      if (page.isClosed()) break;
      if (attempt < attempts) console.log('Google cancelled navigation did not settle; retrying the search URL once.');
    }
  }
  lastError.searchNavigationAborted = true;
  throw lastError;
}

async function openResultsPage(page, base, pageNumber, { navigate, solveCaptcha, seen }) {
  const requested = resultsPageUrl(base, pageNumber);
  const query = searchUrl(base).searchParams.get('q');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await navigate(page, requested);
      if (!await solveCaptcha(page)) return { ok: false, reason: 'pagination-captcha' };
      if (response && response.status() >= 400 && page.url() === response.url()) return { ok: false, reason: 'pagination-http-error' };
      const url = searchUrl(page.url());
      if (!url || Number(url.searchParams.get('start') || 0) !== (pageNumber - 1) * 10) {
        if (attempt === 0) continue;
        return { ok: false, reason: 'pagination-page-mismatch' };
      }
      const ready = await waitForSearchResults(page, pageNumber, query);
      if (!ready.ok) return { ok: false, reason: 'pagination-page-unconfirmed' };
      const state = ready.state;
      if (seen.has(state.signature)) return { ok: false, reason: 'pagination-repeated-results' };
      return { ok: true, state };
    }
  } catch { return { ok: false, reason: 'pagination-navigation-failed' }; }
}

async function searchViaForm(page, query, device) {
  let fields = [];
  try {
    fields = await withGoogleDocument(page, 'search field lookup', () => page.$$('textarea[name="q"], input[name="q"]'));
    for (const field of fields) {
      if (!await field.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly && getComputedStyle(el).visibility === 'visible';
      })) continue;
      if (device === 'mobile') await field.tap(); else await field.click();
      await field.evaluate(el => el.select());
      await page.keyboard.press('Backspace');
      await page.keyboard.type(query, { delay: rand(60, 150) });
      if (!await field.evaluate((el, expected) => el.value === expected && document.activeElement === el, query)) return false;
      const buttonHandle = await field.evaluateHandle(el => [...(el.form?.querySelectorAll('button, input[type="submit"]') || [])]
        .find(button => {
          const r = button.getBoundingClientRect();
          return button.type === 'submit' && !button.disabled && r.width > 0 && r.height > 0 &&
            getComputedStyle(button).visibility === 'visible';
        }) || null);
      const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).then(() => true, () => false);
      try {
        const button = buttonHandle.asElement();
        if (button) {
          if (device === 'mobile') await button.tap(); else await button.click();
        } else { await page.keyboard.press('Enter'); }
      } finally {
        await buttonHandle.dispose();
        await navigation;
      }
      return await navigation;
    }
  } catch (error) {
    console.log(`Google search form failed (${error.name || 'Error'}); using a search URL.`);
  } finally { await Promise.all(fields.map(field => field.dispose().catch(() => {}))); }
  return false;
}

async function positionGoogleResult(page, element, device, { maxSteps = 18 } = {}) {
  await page.bringToFront();
  let previousCenter, stalled = 0;
  for (let step = 0; step <= maxSteps; step++) {
    if (page.isClosed()) return false;
    const box = await element.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height, width: r.width,
        viewportHeight: innerHeight, visible: getComputedStyle(el).visibility === 'visible' };
    });
    if (!box.visible || !box.width || !box.height) return false;
    const center = box.top + box.height / 2;
    if (center >= 8 && center <= box.viewportHeight - 8) return true;
    stalled = previousCenter !== undefined && Math.abs(center - previousCenter) < 1 ? stalled + 1 : 0;
    previousCenter = center;
    if (stalled >= 2) break;
    if (step === maxSteps) break;
    const viewport = page.viewport() || { width: 390, height: 844 };
    if (device === 'mobile') {
      const down = center > box.viewportHeight / 2;
      const distance = Math.min(viewport.height * 0.3, Math.max(50, Math.abs(center - box.viewportHeight / 2) * 0.5));
      const x = viewport.width * 0.5;
      const fromY = viewport.height * (down ? 0.72 : 0.28);
      console.log(`Google results: scrolling to the found site link (${step + 1}/${maxSteps}).`);
      if (!await touchSwipe(page, x, fromY, x, fromY + (down ? -distance : distance), 12)) break;
    } else {
      await page.mouse.wheel({ deltaY: Math.max(-viewport.height * 0.65, Math.min(viewport.height * 0.65, center - box.viewportHeight / 2)) });
    }
    await sleep(600);
  }
  // Keep the known result instead of skipping to another SERP page. Position
  // the same element precisely; followSearchLink still requires a native tap.
  await element.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
  await sleep(200);
  return element.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight;
  });
}

async function findAndVisitTarget(page, targetDomain, device = 'desktop') {
  if (!searchUrl(page.url())) return failedVisit('not-google-search-document');
  const links = await page.$$(GOOGLE_CLICKABLE_LINKS);
  try {
    for (const link of links) {
      const info = await link.evaluate((el, ads) => {
        if (el.closest(ads)) return null;
        const nodes = [el, ...el.querySelectorAll('h2,h3,[role="heading"],span,div')];
        const index = nodes.findIndex(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility === 'visible';
        });
        const raw = el.getAttribute('href') || el.getAttribute('data-href') || el.getAttribute('data-url');
        if (index < 0 || !raw) return null;
        const displayedUrls = [...el.querySelectorAll('cite')].map(node => node.innerText);
        // Some mobile results use plain spans for the displayed URL.
        for (const line of (el.innerText || '').split('\n')) {
          if (/^https?:\/\//i.test(line.trim())) displayedUrls.push(line.trim());
        }
        try { return { href: new URL(raw, location.href).href, index, displayedUrls }; } catch { return null; }
      }, GOOGLE_ADS).catch(() => null);
      const href = info?.href || '';
      const destination = resultDestination(href);
      if (destination ? !matchesTarget(destination, targetDomain) : !opaqueResultMatches(href, info?.displayedUrls || [], targetDomain)) continue;
      console.log('Found Google result:', destination || `${targetDomain} (displayed URL; opaque Google redirect)`);
      let outcome;
      let activePage = page;
      let clickHandle;
      try {
        clickHandle = await link.evaluateHandle((el, index) => [el, ...el.querySelectorAll('h2,h3,[role="heading"],span,div')][index], info.index);
        const clickable = clickHandle.asElement();
        if (!clickable) return failedVisit('result-click-element-missing');
        if (!await positionGoogleResult(page, clickable, device)) {
          console.log('Google target link was found but could not be positioned for a tap; stopping this query.');
          return failedVisit('target-result-not-reachable');
        }
        outcome = await followSearchLink(page, clickable, targetDomain, device);
        activePage = outcome.page;
        if (activePage !== page) await humanizePage(activePage, device);
        if (outcome.diagnostic) console.log('Search click:', redactSensitive(outcome.diagnostic));
        if (!outcome.result.ok && !destination) return outcome.result;
        if (!outcome.result.ok) {
          const reason = outcome.result.reason;
          console.log(`Search click not confirmed (${reason}); trying DIRECT.`);
          await gotoWithRetry(activePage, destination, { waitUntil: 'domcontentloaded', timeout: 30000 });
          outcome.result = await arrivalResult(activePage, targetDomain, 'direct', reason);
        }
        if (!outcome.result.ok) return outcome.result;
        if (outcome.dispose) await outcome.dispose(true);
        await activePage.screenshot({ path: path.join(ARTIFACTS, `${safeFilePart(targetDomain)}_from_google.png`), fullPage: true }).catch(() => {});
        await visitSite(activePage, targetDomain, device).catch(() => console.log('Target reached; subsequent browsing failed.'));
        return outcome.result;
      } finally {
        if (clickHandle) await clickHandle.dispose().catch(() => {});
        if (outcome?.dispose) await outcome.dispose();
        if (activePage !== page) await activePage.close().catch(() => {});
      }
    }
    return null;
  } finally { await Promise.all(links.map(link => link.dispose().catch(() => {}))); }
}

async function scanGoogleResults(page, targetDomain, device, { maxSwipes = 12, findTarget = findAndVisitTarget, pause = sleep } = {}) {
  await page.bringToFront();
  for (let step = 0; step <= maxSwipes; step++) {
    const result = await findTarget(page, targetDomain, device);
    if (result) return result;
    if (step === maxSwipes) break;
    const before = await readScrollState(page);
    const viewport = page.viewport() || { width: 390, height: 844 };
    if (device === 'mobile') {
      console.log(`Google results: touch swipe ${step + 1}/${maxSwipes}; checking visible links.`);
      const x = viewport.width * 0.5;
      if (!await touchSwipe(page, x, viewport.height * 0.72, x, viewport.height * 0.42, 12)) return failedVisit('results-touch-failed');
    } else {
      await page.mouse.wheel({ deltaY: viewport.height * 0.65 });
    }
    await pause(600);
    const after = await readScrollState(page);
    if (after.atBottom || (after.top === before.top && after.max === before.max)) {
      // Allow a lazy result batch to mount before the last scan.
      await pause(1000);
      const final = await findTarget(page, targetDomain, device);
      if (final) return final;
      const settled = await readScrollState(page);
      if (settled.max <= after.max) break;
    }
  }
  return null;
}

async function runSearchAndVisit(browser, proxyAuth, searchQuery, targetDomain, device = 'desktop') {
  const page = await browser.newPage();
  const directSearch = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}&hl=ru`;
  const warmCaptcha = runSearchAndVisit._warmHitCaptcha === true;
  runSearchAndVisit._warmHitCaptcha = false;
  let stage = 'page setup';
  try {
    await humanizePage(page, device);
    await authenticateIfNeeded(page, proxyAuth);
    if (!warmCaptcha) {
      stage = 'Google homepage';
      await gotoWithRetry(page, 'https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (!await waitForGoogle(page, device)) return failedVisit('google-captcha');
      stage = 'search form';
      console.log('--- Entering Google query ---');
      await searchViaForm(page, searchQuery, device);
    }
    stage = 'search response';
    console.log('--- Waiting for Google search response ---');
    // A submitted form can still be navigating after its first response.
    // Observe it before issuing a competing direct-search navigation.
    if (!warmCaptcha) await waitForGoogleLanding(page, searchQuery);
    if (!await waitForGoogle(page, device)) return failedVisit('google-captcha');
    let ready = searchUrl(page.url())
      ? await waitForSearchResults(page, 1, searchQuery)
      : { ok: false };
    if (!ready.ok) {
      stage = 'direct search URL';
      await openGoogleSearch(page, directSearch, searchQuery);
      if (!await waitForGoogle(page, device)) return failedVisit('google-captcha');
      ready = await waitForSearchResults(page, 1, searchQuery);
    }
    if (!ready.ok) {
      console.log(`Google results not confirmed: ${(ready.problems || []).join(',')}; headings=${ready.state?.headingCount || 0}, organic=${ready.state?.resultCount || 0}.`);
      return failedVisit('initial-search-page-unconfirmed');
    }
    const first = ready.state;
    const seen = new Set([first.signature]);
    let scanned = 0;
    let failure = '';
    for (let n = 1; n <= 7; n++) {
      if (n > 1) {
        const next = await openResultsPage(page, first.url, n, {
          navigate: (tab, url) => openGoogleSearch(tab, url, searchQuery),
          solveCaptcha: tab => waitForGoogle(tab, device), seen,
        });
        if (!next.ok) { failure = next.reason; break; }
        seen.add(next.state.signature);
      }
      scanned++;
      stage = `results page ${n}`;
      console.log(`--- Checking Google results page ${n} ---`);
      if (n === 1 && first.evidence === 'headings') console.log(`Google results: ${first.headingCount} headings detected; scanning actual links by target domain.`);
      await sleep(rand(2000, 4000));
      const outcome = await scanGoogleResults(page, targetDomain, device);
      if (outcome) return outcome;
    }
    // Never conceal a Google CAPTCHA/network failure behind a successful direct visit.
    if (failure) return failedVisit(failure);
    console.log(`Target absent from ${scanned} confirmed Google pages; trying DIRECT.`);
    stage = 'direct target visit';
    await gotoWithRetry(page, `https://${targetDomain}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const result = await arrivalResult(page, targetDomain, 'direct', 'target-not-found-in-scanned-results');
    if (result.ok) await visitSite(page, targetDomain, device).catch(() => {});
    return result;
  } catch (error) {
    console.log(`Google query failed at ${stage}: ${redactSensitive(error.message)}`);
    throw error;
  } finally { await page.close().catch(() => {}); }
}

function buildDomains(targetDomain) {
  const list = [targetDomain];
  try {
    const ascii = new URL(`https://${targetDomain}`).hostname;
    if (!list.includes(ascii)) list.push(ascii);
  } catch {}
  return list;
}

async function tryOpenMobileMenu(page, device = 'desktop') {
  const opened = await page.evaluate(() => {
    const pattern = /(menu|burger|hamburger|nav|меню|каталог)/i;
    const controls = Array.from(document.querySelectorAll('button, a, [role="button"], [aria-controls], [aria-expanded]'));

    for (const el of controls) {
      const text = [
        el.textContent,
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('class'),
        el.getAttribute('id'),
        el.getAttribute('data-testid')
      ].filter(Boolean).join(' ');

      const rect = el.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0;
      if (visible && pattern.test(text)) {
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      }
    }

    return false;
  }).catch(() => false);

  if (opened) {
    console.log('  Opened possible mobile menu, recollecting internal links...');
    await sleep(device === 'mobile' ? rand(900, 1600) : rand(500, 1000));
  }

  return opened;
}

async function collectInternalFallbackUrls(page, domainsToMatch, visited) {
  return await page.evaluate(async (domainList, excludeList) => {
    const exclude = new Set(excludeList);
    const seen = new Set();
    const fileRe = /\.(png|jpe?g|gif|svg|webp|pdf|zip|rar|docx?|xlsx?|mp4|mp3)(\?|$)/i;

    function normalize(raw) {
      try {
        const url = new URL(raw, window.location.href);
        if (!/^https?:$/.test(url.protocol)) return null;
        url.hash = '';
        return url.href;
      } catch {
        return null;
      }
    }

    function sameTargetDomain(href) {
      try {
        const host = new URL(href).hostname;
        return domainList.some(dm => host === dm || host.endsWith(`.${dm}`));
      } catch {
        return false;
      }
    }

    function add(raw, source, output) {
      const href = normalize(raw);
      const hrefUrl = href ? new URL(href) : null;
      const currentUrl = new URL(window.location.href);
      if (
        !href ||
        (
          hrefUrl &&
          hrefUrl.hostname === currentUrl.hostname &&
          hrefUrl.pathname.replace(/\/+$/, '') === currentUrl.pathname.replace(/\/+$/, '')
        ) ||
        seen.has(href) ||
        exclude.has(href) ||
        !sameTargetDomain(href) ||
        fileRe.test(href)
      ) {
        return;
      }
      seen.add(href);
      output.push({ href, source });
    }

    const output = [];

    async function getJson(resourcePath) {
      try {
        const response = await fetch(resourcePath, { credentials: 'same-origin' });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    }

    const pages = await getJson('/wp-json/wp/v2/pages?per_page=20&_fields=link,status');
    if (Array.isArray(pages)) {
      for (const item of pages) {
        if (!item.status || item.status === 'publish') add(item.link, 'wp-pages', output);
      }
    }

    const posts = await getJson('/wp-json/wp/v2/posts?per_page=20&_fields=link,status');
    if (Array.isArray(posts)) {
      for (const item of posts) {
        if (!item.status || item.status === 'publish') add(item.link, 'wp-posts', output);
      }
    }

    if (output.length) return output.slice(0, 20);

    async function getText(resourcePath) {
      try {
        const response = await fetch(resourcePath, { credentials: 'same-origin' });
        if (!response.ok) return '';
        return await response.text();
      } catch {
        return '';
      }
    }

    for (const resourcePath of ['/wp-sitemap.xml', '/sitemap.xml']) {
      const text = await getText(resourcePath);
      for (const match of text.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)) {
        add(match[1], 'sitemap', output);
      }
      if (output.length) break;
    }

    return output.slice(0, 20);
  }, domainsToMatch, Array.from(visited)).catch(() => []);
}

const WARM_NEUTRAL_SITES = ['https://www.google.com/', 'https://ru.wikipedia.org/wiki/Автомобиль', 'https://ru.wikipedia.org/wiki/Казань', 'https://ru.wikipedia.org/wiki/Россия'];

function warmHistoryPath(profileDir) {
  return path.join(profileDir, 'warm-history.json');
}

function readWarmHistory(profileDir) {
  try {
    const data = JSON.parse(fs.readFileSync(warmHistoryPath(profileDir), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function appendWarmHistory(profileDir, entry) {
  const history = readWarmHistory(profileDir);
  history.push(entry);
  try {
    fs.writeFileSync(warmHistoryPath(profileDir), JSON.stringify(history, null, 2));
  } catch (e) {
    console.log(`  ⚠️ Failed to persist warm history: ${redactSensitive(e.message)}`);
  }
}

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Open one neutral page and behave like a real returning user: scroll with
 * pauses, idle reads, click a visible organic link and dwell on it.
 */
async function warmVisitPage(browser, proxyAuth, url, device, index, total) {
  warmVisitPage._lastHitCaptcha = false;
  const configuredBudget = Number(setting('WARM_SITE_MAX_MS') || 60000);
  const timeoutMs = Number.isFinite(configuredBudget) && configuredBudget >= 1000
    ? Math.min(configuredBudget, 300000) : 60000;
  console.log(`  [warm ${index}/${total}] opening ${url} (budget ${Math.round(timeoutMs / 1000)}s)`);
  return await runBoundedWarmVisit(browser, async (page, step) => {
    await step('page-setup', () => humanizePage(page, device));
    await step('proxy-auth', () => authenticateIfNeeded(page, proxyAuth));
    await step('traffic-filter', () => limitWarmupTraffic(page));
    const response = await step('navigation', () => gotoWithRetry(page, url, { waitUntil: 'domcontentloaded', timeout: Math.min(20000, timeoutMs) }, 1));
    if (response && !response.ok()) throw new Error('Warm-up page returned an HTTP error');
    console.log(`  [warm ${index}/${total}] ${url}`);
    await step('pause', () => sleep(rand(2500, 5000)));
    if (await hasGoogleChallenge(page)) {
      warmVisitPage._lastHitCaptcha = true;
      console.log(`  [warm ${index}/${total}] captcha wall at ${page.url().substring(0, 80)} — warm-up page skipped`);
      return false;
    }
    await step('activity', () => humanActivity(page, device));
    await step('scroll', () => scrollToBottom(page, device));
    await step('pause', () => sleep(rand(1500, 3500)));

    const link = await step('collect-link', () => page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('a[href^="http"]'));
      for (const el of nodes) {
        const destination = new URL(el.href);
        if (/(^|\.)(dzen\.ru|kinopoisk\.ru|rythm\.yandex\.ru)$/.test(destination.hostname) ||
          (/(^|\.)yandex\.ru$/.test(destination.hostname) && /^\/rythm(?:\/|$)/i.test(destination.pathname)) ||
          /\/(video|reels?|shorts?)(\/|$)/i.test(destination.pathname)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.top > 80 && r.top < window.innerHeight) {
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), href: el.href };
        }
      }
      return null;
    }).catch(() => null));

    if (link) {
      console.log(`  [warm ${index}/${total}] click → ${link.href.substring(0, 80)}`);
      if (device === 'mobile') {
        await step('tap', () => page.touchscreen.tap(link.x, link.y).catch(() => {}));
      } else {
        await step('mouse-move', () => page.mouse.move(link.x, link.y, { steps: rand(8, 16) }).catch(() => {}));
        await step('pause', () => sleep(rand(120, 360)));
        await step('click', () => page.mouse.click(link.x, link.y, { delay: rand(60, 140) }).catch(() => {}));
      }
      await step('pause', () => sleep(rand(3000, 7000)));
      await step('activity', () => humanActivity(page, device));
      await step('scroll', () => scrollToBottom(page, device).catch(() => {}));
      await step('pause', () => sleep(rand(1500, 3000)));
      await step('back', () => page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {}));
      await step('pause', () => sleep(rand(1200, 2500)));
    }
    return true;
  }, {
    timeoutMs,
    log: message => console.log(`  [warm ${index}/${total}] ${url}: ${redactSensitive(message, [proxyAuth?.username, proxyAuth?.password])}`),
  });
}

function warmEnabled() {
  const v = setting('WARM_SESSION');
  return v === undefined ? true : /^(1|true|yes|on)$/i.test(String(v));
}

function warmSiteCount() {
  const n = Number(setting('WARM_SITES') || 4);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
}

/**
 * Warm-up now runs per proxy session (not once forever). It browses a shuffled
 * subset of neutral domains with human behaviour and records the session in
 * warm-history.json so trust accumulates across runs.
 */
async function warmUpProfile(browser, proxyAuth, device, profileDir, sessionNumber) {
  if (!warmEnabled()) {
    console.log('--- Profile warm-up skipped (HAIBO_WARM_SESSION=0) ---');
    return { skipped: true, visited: 0, total: 0 };
  }
  const force = /^(1|true|yes|on)$/i.test(String(setting('FORCE_WARM') || ''));
  const sites = shuffleArray(WARM_NEUTRAL_SITES).slice(0, Math.min(warmSiteCount(), WARM_NEUTRAL_SITES.length));
  const total = sites.length;

  console.log(`--- Warm-up (session ${sessionNumber || '?'}${force ? ' | forced deep' : ''}): ${total} neutral sites ---`);
  let visited = 0;
  let captchaSeen = false;
  for (let i = 0; i < total; i++) {
    const ok = await warmVisitPage(browser, proxyAuth, sites[i], device, i + 1, total);
    if (ok) visited++;
    if (warmVisitPage._lastHitCaptcha) captchaSeen = true;
    if (i < total - 1) await sleep(rand(4000, 9000));
  }

  // A challenge during warm-up makes the next query start at its search URL.
  runSearchAndVisit._warmHitCaptcha = captchaSeen;
  if (captchaSeen) {
    console.log('  Warm-up hit captcha — search will use direct SERP URLs');
  }

  const ip = readWarmHistory(profileDir);
  const entry = { ts: new Date().toISOString(), session: sessionNumber || null, sites: total, visited, device };
  appendWarmHistory(profileDir, entry);
  try {
    if (visited > 0) fs.writeFileSync(path.join(profileDir, '.warmed'), String(Date.now()));
  } catch {}
  console.log(`--- Profile warm-up: ${visited}/${total} sites; total warm sessions=${ip.length + 1} ---`);
  return { skipped: false, visited, total };
}

async function launchBrowserSession(profileDir, proxyAuth) {
  // A visible browser allows manual Google CAPTCHA confirmation.
  // GOOGLE_HEADLESS overrides the existing HAIBO_HEADLESS setting.
  const headless = /^(1|true|yes|on)$/i.test(String(setting('HEADLESS') || ''));
  return await puppeteer.launch({
    headless: headless ? 'new' : false,
    userDataDir: profileDir,
    timeout: Number.isFinite(BROWSER_LAUNCH_TIMEOUT_MS) && BROWSER_LAUNCH_TIMEOUT_MS > 0
      ? BROWSER_LAUNCH_TIMEOUT_MS
      : 45000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      `--proxy-server=http://${proxyAuth.host}:${proxyAuth.port}`,
      '--proxy-bypass-list=<-loopback>',
      '--lang=ru-RU',
      '--accept-lang=ru-RU,ru,en-US,en',
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check'
    ],
    ignoreDefaultArgs: ['--enable-automation']
  });
}

function normalizeProxyIp(ipText) {
  const text = String(ipText || '').trim();
  if (!text) return '';

  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.ip) return String(parsed.ip).trim();
  } catch {}

  return text.replace(/^"|"$/g, '');
}

async function testProxyIp(browser, proxyAuth, device = 'desktop') {
  console.log('--- Testing proxy connectivity ---');
  const maxAttempts = Number.isFinite(PROXY_IP_CHECK_ATTEMPTS) && PROXY_IP_CHECK_ATTEMPTS > 0
    ? Math.floor(PROXY_IP_CHECK_ATTEMPTS)
    : 3;
  const timeoutMs = Number.isFinite(PROXY_IP_CHECK_TIMEOUT_MS) && PROXY_IP_CHECK_TIMEOUT_MS >= 5000
    ? PROXY_IP_CHECK_TIMEOUT_MS
    : 20000;
  const retryWaitMs = Number.isFinite(PROXY_IP_CHECK_RETRY_WAIT_MS) && PROXY_IP_CHECK_RETRY_WAIT_MS >= 1000
    ? PROXY_IP_CHECK_RETRY_WAIT_MS
    : 8000;

  let ipText = null;
  let lastError = null;

  // Mobile proxies occasionally drop the CONNECT tunnel during IP rotation.
  // Recreate the page on each attempt so a poisoned navigation state does not
  // keep the whole session stuck.
  for (let attempt = 1; attempt <= maxAttempts && !ipText; attempt++) {
    const testPage = await browser.newPage();
    try {
      await humanizePage(testPage, device);
      await authenticateIfNeeded(testPage, proxyAuth);
      await gotoWithRetry(testPage, 'https://api.ipify.org?format=json', {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs
      }, 1);
      ipText = await testPage.evaluate(() => document.documentElement.textContent);
    } catch (e) {
      lastError = e;
      console.log(`  Proxy attempt ${attempt}/${maxAttempts} failed: ${redactSensitive(e.message)}`);
      if (attempt < maxAttempts) await sleep(retryWaitMs);
    } finally {
      await testPage.close().catch(() => {});
    }
  }

  if (!ipText) {
    const detail = lastError && lastError.message ? ` Last error: ${lastError.message}` : '';
    throw new Error(`Proxy unreachable after ${maxAttempts} attempts — check geonix account or wait for IP rotation.${detail}`);
  }

  const ip = normalizeProxyIp(ipText);
  console.log('Proxy IP:', ip);
  console.log('');
  return ip;
}

async function openBrowserWithRotatedIp(profileDir, proxyAuth, device, previousIp, sessionNumber) {
  const shouldWaitForRotation = Boolean(previousIp);
  const rotationAttempts = Number.isFinite(PROXY_ROTATION_CHECK_ATTEMPTS) && PROXY_ROTATION_CHECK_ATTEMPTS > 0
    ? Math.floor(PROXY_ROTATION_CHECK_ATTEMPTS)
    : 12;
  const maxAttempts = shouldWaitForRotation ? rotationAttempts : 1;
  const waitMs = Number.isFinite(PROXY_ROTATION_WAIT_MS) && PROXY_ROTATION_WAIT_MS >= 1000
    ? PROXY_ROTATION_WAIT_MS
    : 30000;
  const sessionStartMaxMs = Number.isFinite(PROXY_SESSION_START_MAX_MS) && PROXY_SESSION_START_MAX_MS >= 30000
    ? PROXY_SESSION_START_MAX_MS
    : 180000;
  const startedAt = Date.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (Date.now() - startedAt > sessionStartMaxMs) {
      throw new Error(`Proxy session ${sessionNumber} startup watchdog reached ${Math.round(sessionStartMaxMs / 1000)}s`);
    }

    const browser = await launchBrowserSession(profileDir, proxyAuth);
    let currentIp = null;

    try {
      currentIp = await testProxyIp(browser, proxyAuth, device);
    } catch (e) {
      await browser.close().catch(() => {});
      console.log(`--- Proxy check failed while waiting for rotation before session ${sessionNumber}: ${redactSensitive(e.message)}`);
      if (attempt < maxAttempts) {
        if (Date.now() - startedAt + waitMs > sessionStartMaxMs) {
          throw new Error(`Proxy session ${sessionNumber} startup watchdog reached ${Math.round(sessionStartMaxMs / 1000)}s after failed check`);
        }
        console.log(`--- Waiting ${Math.round(waitMs / 1000)}s before retrying proxy session ${sessionNumber} (${attempt}/${maxAttempts}) ---`);
        await sleep(waitMs);
        continue;
      }
      throw e;
    }

    if (!shouldWaitForRotation || currentIp !== previousIp) {
      if (shouldWaitForRotation) {
        console.log(`--- Proxy IP changed: ${previousIp} -> ${currentIp} ---`);
      }
      return { browser, ip: currentIp };
    }

    console.log(`--- Proxy IP still ${currentIp}; waiting for rotation before session ${sessionNumber} (${attempt}/${maxAttempts}) ---`);
    await browser.close().catch(() => {});

    if (attempt < maxAttempts) {
      if (Date.now() - startedAt + waitMs > sessionStartMaxMs) {
        throw new Error(`Proxy session ${sessionNumber} startup watchdog reached ${Math.round(sessionStartMaxMs / 1000)}s while waiting for IP change`);
      }
      await sleep(waitMs);
    }
  }

  console.log(`--- Proxy IP did not change after ${maxAttempts} checks; continuing anyway ---`);
  const browser = await launchBrowserSession(profileDir, proxyAuth);
  try {
    const ip = await testProxyIp(browser, proxyAuth, device);
    return { browser, ip };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

async function main() {
  const { projectName, targetDomain, device, queries } = resolveCli();
  if (!queries.length || queries.some(query => typeof query !== 'string' || !query.trim())) {
    throw new Error('Project must contain non-empty search queries');
  }
  const proxyAuth = getPrimaryProxy();
  const queriesPerSession = Number.isFinite(QUERIES_PER_PROXY_SESSION) && QUERIES_PER_PROXY_SESSION > 0
    ? Math.floor(QUERIES_PER_PROXY_SESSION)
    : 4;

  console.log('=== Google Search & Visit Bot ===');
  console.log('Project:', projectName);
  console.log('Target:', targetDomain);
  console.log(`Device: ${device}`);
  console.log(`Queries (${queries.length}):`, queries.join(' | '));
  console.log(`Proxy: ${proxyAuth.host}:${proxyAuth.port}`);
  console.log(`Proxy rotation: ${queriesPerSession} queries per browser session`);
  console.log('');

  // Keep the original .profiles/<project> untouched. Probes have separate
  // browser storage; each project/device/IP gets its own persistent directory.
  const profilesRoot = GOOGLE_ROOT;
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const projectKey = encodeURIComponent(projectName).replace(/\./g, '%2E');
  const probeDir = path.join(profilesRoot, '.proxy-check', projectKey, device);
  fs.mkdirSync(probeDir, { recursive: true });
  console.log('Profiles: separate persistent storage for each project/device/IP');

  const startProfileSession = (previous, number, initialIp) => openIpProfileSession({
    root: profilesRoot, projectName, device, initialIp,
    probe: () => openBrowserWithRotatedIp(probeDir, proxyAuth, device, previous, number),
    launch: dir => launchBrowserSession(dir, proxyAuth),
    checkIp: activeBrowser => testProxyIp(activeBrowser, proxyAuth, device),
    warm: (activeBrowser, dir) => warmUpProfile(activeBrowser, proxyAuth, device, dir, number),
  });

  const results = [];
  let previousIp = null;
  let sessionNumber = 0;
  let browser = null;
  const proxySessionRetryWaitMs = Number.isFinite(PROXY_SESSION_RETRY_WAIT_MS) && PROXY_SESSION_RETRY_WAIT_MS >= 1000
    ? PROXY_SESSION_RETRY_WAIT_MS
    : 300000;

  try {
    for (let batchStart = 0; batchStart < queries.length; batchStart += queriesPerSession) {
      sessionNumber++;
      const batchEnd = Math.min(batchStart + queriesPerSession, queries.length);
      console.log(`\n========== PROXY SESSION ${sessionNumber}: queries ${batchStart + 1}-${batchEnd}/${queries.length} ==========`);

      let session = null;
      let sessionStartAttempt = 0;
      while (!session) {
        sessionStartAttempt++;
        try {
          session = await startProfileSession(previousIp, sessionNumber);
        } catch (e) {
          console.log(`--- Proxy session ${sessionNumber} start attempt ${sessionStartAttempt} failed: ${redactSensitive(e.message)}`);
          console.log(`--- Waiting ${Math.round(proxySessionRetryWaitMs / 1000)}s before retrying the same proxy session. Press Ctrl+C to stop. ---`);
          await sleep(proxySessionRetryWaitMs);
        }
      }

      browser = session.browser;
      previousIp = session.ip;

      for (let i = batchStart; i < batchEnd; i++) {
        // Rotation can happen during the pause between queries too. Check
        // before another search and switch storage when an IP change is seen.
        if (i > batchStart) {
          let ready = false;
          while (!ready) {
            try {
              if (browser) {
                const observedIp = normalizeIp(await testProxyIp(browser, proxyAuth, device));
                if (observedIp === session.ip) {
                  ready = true;
                  continue;
                }
                console.log('--- IP changed between queries; switching to its profile ---');
                await browser.close();
                browser = null;
                session = await startProfileSession(null, sessionNumber, observedIp);
              } else {
                session = await startProfileSession(null, sessionNumber);
              }
              browser = session.browser;
              previousIp = session.ip;
              ready = true;
            } catch (e) {
              if (browser) await browser.close().catch(() => {});
              browser = null;
              console.log(`--- Profile/IP check failed (${e.name}); retrying the same query in ${Math.round(proxySessionRetryWaitMs / 1000)}s ---`);
              await sleep(proxySessionRetryWaitMs);
            }
          }
        }
        const query = queries[i];
        console.log(`\n========== QUERY ${i + 1}/${queries.length}: ${query} ==========`);

        let outcome = failedVisit('query-failed');
        try {
          outcome = await runSearchAndVisit(browser, proxyAuth, query, targetDomain, device);
        } catch (e) {
          console.log(`Query failed: ${redactSensitive(e.message, [proxyAuth.username, proxyAuth.password])}`);
          outcome = failedVisit(e.searchNavigationAborted ? 'search-navigation-aborted'
            : TRANSIENT_NET_ERRORS.test(e.message || '') ? 'network-error' : 'query-error');
        }

        results.push({ query, ...outcome, ip: previousIp, profileId: session.profileId });
        console.log(formatVisitSummary(results[results.length - 1]));

        if (i < batchEnd - 1) {
          const pause = rand(45000, 90000);
          console.log(`\n--- Pausing ${Math.round(pause / 1000)}s before next query ---`);
          await sleep(pause);
        }
      }

      console.log(`--- Closing browser for proxy session ${sessionNumber} ---`);
      await browser.close();
      browser = null;

      if (batchEnd < queries.length) {
        console.log(`--- Completed ${batchEnd}/${queries.length} queries; next browser session will wait for proxy IP rotation ---`);
      }
    }

    console.log('\n=== SUMMARY ===');
    for (const r of results) {
      console.log(formatVisitSummary(r));
    }
    console.log(`Totals: SEARCH=${results.filter(r => r.ok && r.source === 'search').length} | DIRECT=${results.filter(r => r.ok && r.source === 'direct').length} | FAIL=${results.filter(r => !r.ok).length}`);
  } finally {
    if (browser) {
      console.log('--- Closing browser ---');
      await browser.close().catch(() => {});
    }
    console.log('Done.');
  }
}

async function visitSite(page, targetDomain, device = 'desktop') {
  const domainsToMatch = buildDomains(targetDomain);
  console.log('--- Browsing target site ---');
  await sleep(rand(2000, 4000));
  const preparation = await prepareSiteBrowsing(page, targetDomain, device);
  if (preparation !== 'not-needed') console.log(`  Site browsing preparation: ${preparation}`);
  if (!['not-needed', 'pickup-selected'].includes(preparation)) return { confirmed: 0, clicks: 0, directOpens: 0 };

  const visited = new Set([page.url()]);
  const attempted = new Set();
  const maxPages = rand(2, 5);
  let confirmed = 0;
  let clicks = 0;
  let directOpens = 0;
  const readPage = async () => {
    const before = await readScrollState(page);
    await humanActivity(page, device);
    await scrollToBottom(page, device);
    await sleep(rand(2500, 6000));
    const after = await readScrollState(page);
    console.log(`  Page scroll position: ${Math.round(before.top)} -> ${Math.round(after.top)} (range ${Math.round(after.max)})`);
  };
  await readPage();

  for (let round = 0; round < maxPages + 3 && confirmed < maxPages; round++) {
    let candidates = await collectVisibleInternalLinks(page, targetDomain, [...visited, ...attempted]);
    if (!candidates.length && round === 0) {
      await tryOpenMobileMenu(page, device);
      candidates = await collectVisibleInternalLinks(page, targetDomain, [...visited, ...attempted]);
    }
    if (!candidates.length) candidates = await collectInternalFallbackUrls(page, domainsToMatch, new Set([...visited, ...attempted]));
    if (!candidates.length) {
      console.log('  No unvisited internal pages available');
      break;
    }
    const chosen = candidates[Math.floor(Math.random() * Math.min(candidates.length, 4))];
    attempted.add(chosen.href);
    const before = pageKey(page.url());
    const sourcePage = page;
    try {
      const state = await prepareSiteBrowsing(page, targetDomain, device);
      if (!['not-needed', 'pickup-selected'].includes(state)) {
        console.log(`  Browsing stopped: ${state}`);
        break;
      }
      let result;
      if (chosen.source === 'dom-link') {
        console.log(`  Clicking internal link: ${chosen.href}`);
        result = await openInternalLink(page, chosen.href, targetDomain, device);
      } else {
        console.log(`  Opening discovered page (${chosen.source}): ${chosen.href}`);
        await gotoWithRetry(page, chosen.href, { waitUntil: 'domcontentloaded', timeout: 20000 }, 1);
        const arrival = await arrivalResult(page, targetDomain, 'direct');
        result = { ok: arrival.ok && before !== pageKey(page.url()), reason: 'direct-page-not-reached' };
      }
      if (!result.ok) {
        console.log(`  Internal transition not confirmed: ${result.reason}`);
        if (!matchesTarget(page.url(), targetDomain)) break;
        continue;
      }
      if (result.page) page = result.page;
      confirmed++;
      if (chosen.source === 'dom-link') clicks++; else directOpens++;
      visited.add(chosen.href);
      visited.add(page.url());
      console.log(`  Confirmed internal page: ${page.url()}`);
      await sleep(rand(1500, 3000));
      await readPage();
      await page.screenshot({ path: path.join(ARTIFACTS, `${safeFilePart(targetDomain)}_page_${confirmed}.png`), fullPage: true }).catch(() => {});
    } catch (error) {
      console.log(`  Internal browsing step failed (${error.name || 'Error'}): ${redactSensitive(error.message)}`);
      if (!matchesTarget(page.url(), targetDomain)) break;
    } finally {
      if (page !== sourcePage) {
        await page.close().catch(() => {});
        page = sourcePage;
      }
      await page.bringToFront().catch(() => {});
    }
  }
  await page.screenshot({ path: path.join(ARTIFACTS, `${safeFilePart(targetDomain)}_final.png`), fullPage: true }).catch(() => {});
  console.log(`Confirmed internal pages: ${confirmed} | link clicks: ${clicks} | direct opens: ${directOpens}`);
  return { confirmed, clicks, directOpens };
}

if (require.main === module) {
  if (process.argv.includes('--help')) {
    console.log('node bot-haibo/google_search_visit.js --project <name> ["query" ...]');
    console.log('Uses projects.json (optional googleQueries), existing .env proxy and isolated .profiles/google/.');
    console.log('GOOGLE_<setting> overrides HAIBO_<setting>. CAPTCHA: checkbox + optional DGX images, manual fallback; GOOGLE_CAPTCHA_WAIT_MS=180000.');
    console.log('Use --list-projects to list projects without launching a browser.');
  } else if (process.argv.includes('--list-projects')) {
    console.log(Object.keys(PROJECTS).join('\n'));
  } else {
    main().catch(error => {
      const proxy = proxies?.[0] || {};
      console.error('Fatal error:', redactSensitive(error.message, [proxy.username, proxy.password]));
      process.exitCode = 1;
    });
  }
}

module.exports = { GOOGLE_ROOT, ARTIFACTS, GOOGLE_RESULTS, GOOGLE_CLICKABLE_LINKS, GOOGLE_ADS, setting, resolveCli, withGoogleDocument, tryClickGoogleCheckbox, googleCheckboxExpired,
  googleHost, searchUrl, resultsPageUrl, resultDestination, opaqueResultMatches, isCaptchaPage,
  hasGoogleChallenge, handleConsent, waitForGoogle, readSearchPage,
  normalizedQuery, searchPageProblems, confirmedSearchPage, waitForSearchResults, openResultsPage,
  waitForGoogleLanding, openGoogleSearch,
  positionGoogleResult,
  searchViaForm, findAndVisitTarget, scanGoogleResults, runSearchAndVisit };

