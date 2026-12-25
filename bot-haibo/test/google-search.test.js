const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const puppeteer = require('puppeteer');
// Browser fixtures must not use a user's configured DGX service.
process.env.GOOGLE_VISION_ENABLED = '0';
const google = require('../google_search_visit');
const { matchesTarget, failedVisit, arrivalResult, followSearchLink } = require('../visit-result');
const base = 'https://www.google.ru/search?q=fixture&hl=ru';
let browser;
before(async () => { browser = await puppeteer.launch({ headless: true, args: [
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--disable-features=SearchPrefetchService,SearchPreload,Prerender2',
] }); });
after(async () => { if (browser) await browser.close(); });

test('Google pagination preserves query and language with offsets 0 through 60', () => {
  for (let n = 1; n <= 7; n++) {
    const url = new URL(google.resultsPageUrl(base + '&num=100#bottom', n));
    assert.equal(url.searchParams.get('start'), String((n - 1) * 10));
    assert.equal(url.searchParams.get('q'), 'fixture');
    assert.equal(url.searchParams.get('hl'), 'ru');
    assert.equal(url.searchParams.has('num'), false);
    assert.equal(url.hash, '');
  }
  for (const url of ['https://www.google.com/sorry/', 'https://google.com.attacker.test/search?q=x', 'https://ya.ru/search?q=x']) {
    assert.throws(() => google.resultsPageUrl(url, 2));
  }
  assert.throws(() => google.resultsPageUrl(base, 0));
  assert.throws(() => google.resultsPageUrl(base, 1.5));
});

test('Google redirects unwrap only web URLs and domain matching rejects impersonators', () => {
  assert.equal(google.resultDestination('https://www.google.com/url?q=https%3A%2F%2Ftarget.test%2Fpage'), 'https://target.test/page');
  assert.equal(google.resultDestination('https://www.google.ru/url?url=https%3A%2F%2Ftarget.test%2F'), 'https://target.test/');
  assert.equal(google.resultDestination('https://www.google.com/search?q=target.test'), '');
  assert.equal(google.resultDestination('https://www.google.com/url?q=javascript:alert(1)'), '');
  assert.equal(matchesTarget(google.resultDestination('https://target.test.attacker.test/'), 'target.test'), false);
  assert.equal(matchesTarget(google.resultDestination('https://shop.target.test/'), 'target.test'), true);
  assert.equal(matchesTarget(google.resultDestination('https://xn--e1afmkfd.xn--p1ai/'), 'пример.рф'), true);
});

test('configuration reads existing projects and keeps profiles/artifacts inside Google storage', () => {
  assert.equal(google.resolveCli(['--project', 'horgos-auto', 'test query']).queries[0], 'test query');
  assert.throws(() => google.resolveCli(['--project']), /Missing project/);
  assert.equal(google.GOOGLE_ROOT, path.resolve(__dirname, '../.profiles/google'));
  assert.equal(path.dirname(google.ARTIFACTS), google.GOOGLE_ROOT);
});

async function fixture(mode = 'normal', mobile = false) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: mobile ? 390 : 1280, height: 800, isMobile: mobile, hasTouch: mobile });
  const requested = [];
  let challenged = false;
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    const start = Number(url.searchParams.get('start') || 0);
    if (request.isNavigationRequest()) requested.push(url.href);
    if (['/url', '/goto'].includes(url.pathname) && google.resultDestination(url.href)) return request.respond({
      status: 302, headers: { location: google.resultDestination(url.href) },
    });
    if (url.hostname === 'target.test') return request.respond({ contentType: 'text/html', body: '<h1>Target fixture</h1>' });
    if (mode === 'network-error' && start > 0) return request.abort();
    if (mode === 'http-error' && start > 0) return request.respond({ status: 503, body: 'Unavailable' });
    if (mode === 'redirect-first' && start > 0) return request.respond({ status: 302, headers: { location: base } });
    if (mode === 'captcha' && start > 0 && !challenged) {
      challenged = true;
      return request.respond({ status: 302, headers: { location: 'https://www.google.ru/sorry/index' } });
    }
    const body = url.pathname.startsWith('/sorry') ? '<form id="captcha-form">Challenge fixture</form>' :
      mode === 'no-results' ? '<p>No results</p>' :
      `<div id="search"><a href="https://result.test/${mode === 'repeat' ? 0 : start}"><h3>Result</h3></a></div>`;
    return request.respond({ contentType: 'text/html; charset=utf-8', body });
  });
  await page.goto(base);
  return { context, page, requested };
}

async function openSecond(f, overrides = {}) {
  const first = await google.readSearchPage(f.page);
  return google.openResultsPage(f.page, base, 2, {
    seen: new Set([first.signature]), navigate: (page, url) => page.goto(url),
    solveCaptcha: async () => true, ...overrides,
  });
}

test('desktop and mobile confirm second page with actual changed results', async () => {
  for (const mobile of [false, true]) {
    const f = await fixture('normal', mobile);
    try { assert.equal((await openSecond(f)).ok, true); }
    finally { await f.context.close(); }
  }
});

test('repeated results, wrong offsets/queries and ads cannot confirm a results page', async () => {
  const f = await fixture('repeat');
  try {
    assert.equal((await openSecond(f)).reason, 'pagination-repeated-results');
    const first = await google.readSearchPage(f.page);
    assert.equal(google.confirmedSearchPage(first, 2, 'wrong query'), false);
    assert.equal(google.confirmedSearchPage({ ...first, url: base + '&start=20' }, 2, 'fixture'), false);
    await f.page.setContent('<div id="search"><div id="tads"><a href="https://target.test"><h3>Ad</h3></a></div></div>');
    assert.equal((await google.readSearchPage(f.page)).signature, '');
  } finally { await f.context.close(); }
});

test('redirect to first page retries once and network/HTTP failures remain failures', async () => {
  for (const [mode, reason] of [['redirect-first', 'pagination-page-mismatch'], ['network-error', 'pagination-navigation-failed'], ['http-error', 'pagination-http-error']]) {
    const f = await fixture(mode);
    try {
      assert.equal((await openSecond(f)).reason, reason);
      if (mode === 'redirect-first') assert.equal(f.requested.filter(url => url.includes('start=10')).length, 2);
    } finally { await f.context.close(); }
  }
});

test('CAPTCHA clearance restores requested page; uncleared CAPTCHA blocks pagination', async () => {
  for (const clear of [true, false]) {
    const f = await fixture('captcha');
    try {
      const result = await openSecond(f, { solveCaptcha: async page => {
        if (!clear) return false;
        if (google.isCaptchaPage(page.url())) await page.goto(base);
        return true;
      } });
      assert.equal(result.ok, clear);
      if (!clear) assert.equal(result.reason, 'pagination-captcha');
    } finally { await f.context.close(); }
  }
});

const source = fs.readFileSync(path.resolve(__dirname, '../google_search_visit.js'), 'utf8');
function flow(scans, overrides = {}) {
  const code = source.slice(source.indexOf('async function runSearchAndVisit('), source.indexOf('function buildDomains('));
  const environment = {
    ...google, URL, console: { log() {} }, failedVisit, arrivalResult,
    sleep: async () => {}, rand: min => min, humanizePage: async () => {},
    authenticateIfNeeded: async () => {}, scrollToBottom: async () => {},
    gotoWithRetry: (page, url) => page.goto(url), searchViaForm: async page => { await page.goto(base); return true; },
    waitForGoogle: async () => true,
    findAndVisitTarget: async page => { scans.push(page.url()); return null; },
    visitSite: async () => {}, ...overrides,
  };
  environment.scanGoogleResults = overrides.scanGoogleResults || ((...args) => environment.findAndVisitTarget(...args));
  return vm.runInNewContext(code + ';runSearchAndVisit', environment);
}

test('full query scans seven Google pages then labels fallback DIRECT and closes search tab', async () => {
  const f = await fixture();
  const scans = [];
  try {
    const result = await flow(scans)({ newPage: async () => f.page }, {}, 'fixture', 'target.test');
    assert.deepEqual(scans.map(url => Number(new URL(url).searchParams.get('start') || 0)), [0, 10, 20, 30, 40, 50, 60]);
    assert.equal(result.ok, true);
    assert.equal(result.source, 'direct');
    assert.equal(f.page.isClosed(), true);
  } finally { await f.context.close(); }
});

test('query cannot turn a pagination CAPTCHA or failure into a successful direct visit', async () => {
  for (const mode of ['http-error', 'captcha']) {
    const f = await fixture(mode);
    const scans = [];
    try {
      const result = await flow(scans, { waitForGoogle: async page => !await google.hasGoogleChallenge(page) })(
        { newPage: async () => f.page }, {}, 'fixture', 'target.test');
      assert.equal(result.ok, false);
      assert.equal(scans.length, 1);
      assert.equal(f.requested.some(url => new URL(url).hostname === 'target.test'), false);
      assert.equal(f.page.isClosed(), true);
    } finally { await f.context.close(); }
  }
});

test('Google form supports textarea and ignores a hidden input without submitting a partial query', async () => {
  const f = await fixture();
  try {
    await f.page.setContent('<input name="q" style="display:none"><form action="https://www.google.ru/search"><textarea name="q"></textarea><button type="submit">Search</button></form>');
    assert.equal(await google.searchViaForm(f.page, 'тест google', 'desktop'), true);
    assert.equal(new URL(f.page.url()).searchParams.get('q'), 'тест google');
  } finally { await f.context.close(); }
});

test('manual CAPTCHA detection uses DOM as well as URL and headless mode fails promptly', async () => {
  const f = await fixture();
  const previous = process.env.GOOGLE_HEADLESS;
  const previousWait = process.env.GOOGLE_CHECKBOX_WAIT_MS;
  try {
    await f.page.setContent('<form id="captcha-form">Challenge</form>');
    assert.equal(await google.hasGoogleChallenge(f.page), true);
    process.env.GOOGLE_HEADLESS = '1';
    process.env.GOOGLE_CHECKBOX_WAIT_MS = '0';
    assert.equal(await google.waitForGoogle(f.page, 'desktop'), false);
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_HEADLESS; else process.env.GOOGLE_HEADLESS = previous;
    if (previousWait === undefined) delete process.env.GOOGLE_CHECKBOX_WAIT_MS; else process.env.GOOGLE_CHECKBOX_WAIT_MS = previousWait;
    await f.context.close();
  }
});

test('native Google result click reaches target and is attributed SEARCH on desktop and mobile', async () => {
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function runSearchAndVisit('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink,
    path, safeFilePart: x => x, console: { log() {} }, redactSensitive: x => x,
    humanizePage: async () => {}, visitSite: async () => {},
    gotoWithRetry: (page, url) => page.goto(url),
  });
  for (const mobile of [false, true]) {
    const f = await fixture('normal', mobile);
    try {
      await f.page.setContent('<div id="search"><div id="tads"><a href="https://target.test/ad"><h3>Ad</h3></a></div><a href="https://target.test/page"><h3>Organic</h3></a></div>');
      const result = await find(f.page, 'target.test', mobile ? 'mobile' : 'desktop');
      assert.equal(result.ok, true);
      assert.equal(result.source, 'search');
      assert.equal(f.page.url(), 'https://target.test/page');
    } finally { await f.context.close(); }
  }
});

function replaceDocumentDuringNextRead(page) {
  const evaluate = page.evaluate.bind(page);
  let replaced = false;
  let navigation;
  page.evaluate = async (...args) => {
    if (!replaced) {
      replaced = true;
      const readingOldDocument = evaluate(() => new Promise(resolve => setTimeout(() => resolve(false), 2000)));
      const replace = async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        await page.goto(base + '&redirected=1');
      };
      navigation = replace();
      // The original read must fail when Chromium destroys its context.
      try { return await readingOldDocument; }
      finally { await navigation; }
    }
    return evaluate(...args);
  };
  return () => replaced;
}

test('real document replacement during results read reacquires the document without closing the page', async () => {
  const f = await fixture();
  try {
    const replaced = replaceDocumentDuringNextRead(f.page);
    const state = await google.readSearchPage(f.page);
    assert.equal(replaced(), true);
    assert.equal(google.confirmedSearchPage(state, 1, 'fixture'), true);
    assert.equal(f.page.isClosed(), false);
    assert.equal(new URL(state.url).searchParams.get('redirected'), '1');
  } finally { await f.context.close(); }
});

test('redirect immediately after query submission reaches results scan before tab cleanup', async () => {
  const f = await fixture();
  const scans = [];
  let submissions = 0;
  try {
    const result = await flow(scans, {
      waitForGoogle: google.waitForGoogle,
      searchViaForm: async page => {
        submissions++;
        await page.goto(base);
        replaceDocumentDuringNextRead(page);
        return true;
      },
      findAndVisitTarget: async page => {
        assert.equal(page.isClosed(), false);
        scans.push(page.url());
        return { ok: true, source: 'search', reason: 'fixture-target' };
      },
      redactSensitive: value => value,
    })({ newPage: async () => f.page }, {}, 'fixture', 'target.test');
    assert.equal(result.ok, true);
    assert.equal(scans.length, 1);
    assert.equal(submissions, 1);
    assert.equal(f.page.isClosed(), true);
  } finally { await f.context.close(); }
});

test('document recovery is bounded and does not retry unrelated or closed-page errors', async () => {
  const page = { isClosed: () => false, waitForFunction: async () => ({ dispose: async () => {} }) };
  let attempts = 0;
  await assert.rejects(google.withGoogleDocument(page, 'fixture stage', async () => {
    attempts++;
    throw new Error('Execution context was destroyed, most likely because of a navigation.');
  }, { maxAttempts: 2, timeoutMs: 1000 }), /fixture stage: document kept changing/);
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(google.withGoogleDocument(page, 'fixture stage', async () => {
    attempts++;
    throw new Error('Unrelated failure');
  }), /Unrelated failure/);
  assert.equal(attempts, 1);
  await assert.rejects(google.withGoogleDocument({ isClosed: () => true }, 'fixture stage', async () => {
    throw new Error('Must not run');
  }), /page closed/);
});

async function checkboxFixture({ mobile = false, kind = 'enterprise', clear = false, decoys = false, delayMs = 0, expireFirst = false, expireAlways = false, initDelayMs = 0 } = {}) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: mobile ? 390 : 1280, height: 800, isMobile: mobile, hasTouch: mobile });
  const widget = `https://www.google.com/recaptcha/${kind}/anchor?k=fixture`;
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    let body;
    if (url.hostname === 'widget-fixture.test') {
      setTimeout(() => request.respond({ contentType: 'application/javascript', body: '// initialized' }).catch(() => {}), initDelayMs);
      return;
    }
    if (url.pathname.endsWith('/anchor') || url.hostname === 'unrelated.test') {
      body = `<button id="recaptcha-anchor" role="checkbox" aria-checked="false" style="width:40px;height:40px">Check</button>
        ${initDelayMs ? '<script src="https://widget-fixture.test/ready.js"></script>' : ''}
        <script>window.touches=0;document.addEventListener('touchstart',()=>window.touches++);
        window.checks=0;document.getElementById('recaptcha-anchor').onclick=function(){window.checks++;
          const expired=${expireAlways}||(${expireFirst}&&window.checks===1);
          this.setAttribute('aria-checked',expired?'false':'true');
          document.querySelector('.rc-anchor-error-msg')?.remove();
          if(expired){const error=document.createElement('div');error.className='rc-anchor-error-msg';error.textContent='Время проверки истекло. Установите флажок ещё раз.';document.body.append(error);}
          parent.postMessage({clicked:true,touches:window.touches},'*');};</script>`;
    } else if (url.pathname.startsWith('/sorry')) {
      body = `<meta name="viewport" content="width=device-width,initial-scale=1"><form id="captcha-form"><div id="recaptcha"></div></form>
        ${decoys ? `<iframe style="display:none" src="${widget}&hidden=1"></iframe><iframe src="https://unrelated.test/embed"></iframe>` : ''}
        <div id="widget-slot"></div><script>setTimeout(()=>{document.getElementById('widget-slot').innerHTML=${JSON.stringify(`<iframe width="300" height="90" src="${widget}"></iframe>`)}},${delayMs})</script>
        <script>window.clicks=0;window.touchClicks=0;window.addEventListener('message',e=>{if(e.data.clicked){window.clicks++;window.touchClicks+=e.data.touches;${clear ? `if(window.clicks>=${expireFirst ? 2 : 1})location.href=${JSON.stringify(base)};` : ''}}});</script>`;
    } else { body = '<div id="search"><a href="https://result.test/0"><h3>Result</h3></a></div>'; }
    return request.respond({ contentType: 'text/html; charset=utf-8', body });
  });
  await page.goto('https://www.google.ru/sorry/index', { waitUntil: 'load' });
  return { context, page };
}

test('Google checkbox is clicked once inside Enterprise and api2 frames with desktop/matching touch input', async () => {
  for (const kind of ['enterprise', 'api2']) {
    for (const mobile of [false, true]) {
      const f = await checkboxFixture({ kind, mobile });
      try {
        assert.equal(await google.tryClickGoogleCheckbox(f.page, mobile ? 'mobile' : 'desktop'), 'clicked');
        await f.page.waitForFunction(() => window.clicks === 1);
        assert.equal(await google.tryClickGoogleCheckbox(f.page, mobile ? 'mobile' : 'desktop'), 'already-checked');
        assert.equal(await f.page.evaluate(() => window.clicks), 1);
        assert.equal(await f.page.evaluate(() => window.touchClicks > 0), mobile);
      } finally { await f.context.close(); }
    }
  }
});

test('hidden and unrelated iframe checkboxes are skipped in favor of the visible Google widget', async () => {
  const f = await checkboxFixture({ decoys: true });
  try {
    assert.equal(await google.tryClickGoogleCheckbox(f.page, 'desktop'), 'clicked');
    await f.page.waitForFunction(() => window.clicks === 1);
    const frames = f.page.frames();
    for (const frame of frames.filter(frame => frame.url().includes('hidden=1') || frame.url().includes('unrelated.test'))) {
      assert.equal(await frame.$eval('#recaptcha-anchor', el => el.getAttribute('aria-checked')), 'false');
    }
  } finally { await f.context.close(); }
});

test('checkbox clearance resumes Google checking without waiting for manual timeout', async () => {
  const f = await checkboxFixture({ clear: true });
  try {
    assert.equal(await google.waitForGoogle(f.page, 'desktop'), true);
    assert.equal(google.confirmedSearchPage(await google.readSearchPage(f.page), 1, 'fixture'), true);
    assert.equal(f.page.isClosed(), false);
  } finally { await f.context.close(); }
});

test('missing Google widget produces a bounded no-checkbox result without clicking the outer document', async () => {
  const f = await fixture();
  try {
    await f.page.setContent('<form id="captcha-form"><button id="recaptcha-anchor" role="checkbox" onclick="window.badClick=true">Unrelated</button></form>');
    assert.equal(await google.tryClickGoogleCheckbox(f.page, 'desktop', { timeoutMs: 0 }), 'not-found');
    assert.equal(await f.page.evaluate(() => !!window.badClick), false);
    await f.page.close();
    assert.equal(await google.tryClickGoogleCheckbox(f.page, 'desktop'), 'page-closed');
  } finally { await f.context.close(); }
});

test('Google checkbox arriving after the former 8-second budget is still clicked', async () => {
  const f = await checkboxFixture({ delayMs: 9000 });
  try {
    const start = Date.now();
    assert.equal(await google.tryClickGoogleCheckbox(f.page, 'desktop'), 'clicked');
    assert.ok(Date.now() - start >= 8500);
    await f.page.waitForFunction(() => window.clicks === 1);
  } finally { await f.context.close(); }
});

test('checkbox appearing after the initial wait is picked up during continued waiting and clears', async () => {
  const f = await checkboxFixture({ delayMs: 900, clear: true });
  const previous = process.env.GOOGLE_CHECKBOX_WAIT_MS;
  const previousHeadless = process.env.GOOGLE_HEADLESS;
  try {
    process.env.GOOGLE_CHECKBOX_WAIT_MS = '100';
    process.env.GOOGLE_HEADLESS = '0';
    assert.equal(await google.waitForGoogle(f.page, 'desktop'), true);
    assert.equal(google.confirmedSearchPage(await google.readSearchPage(f.page), 1, 'fixture'), true);
    assert.equal(f.page.isClosed(), false);
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_CHECKBOX_WAIT_MS; else process.env.GOOGLE_CHECKBOX_WAIT_MS = previous;
    if (previousHeadless === undefined) delete process.env.GOOGLE_HEADLESS; else process.env.GOOGLE_HEADLESS = previousHeadless;
    await f.context.close();
  }
});

test('expired Google verification is recognized from a visible unchecked widget only', async () => {
  const f = await checkboxFixture();
  try {
    await f.page.waitForFunction(() => !!document.querySelector('iframe'));
    let frame;
    for (let attempt = 0; attempt < 30; attempt++) {
      frame = f.page.frames().find(frame => frame.url().includes('/enterprise/anchor'));
      if (frame && await frame.$('#recaptcha-anchor')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await frame.evaluate(() => {
      const error = document.createElement('div');
      error.id = 'expiry-fixture'; error.style.display = 'none';
      error.textContent = 'Время проверки истекло. Установите флажок ещё раз.';
      document.body.append(error);
    });
    assert.equal(await google.googleCheckboxExpired(f.page), false);
    await frame.$eval('#expiry-fixture', el => { el.style.display = 'block'; });
    assert.equal(await google.googleCheckboxExpired(f.page), true);
    await frame.$eval('#recaptcha-anchor', el => el.setAttribute('aria-checked', 'true'));
    assert.equal(await google.googleCheckboxExpired(f.page), false);
  } finally { await f.context.close(); }
});

test('expired verification receives one fresh checkbox attempt and can reach results', async () => {
  const f = await checkboxFixture({ expireFirst: true, clear: true });
  try {
    assert.equal(await google.waitForGoogle(f.page, 'desktop'), true);
    assert.equal(google.confirmedSearchPage(await google.readSearchPage(f.page), 1, 'fixture'), true);
    assert.equal(f.page.isClosed(), false);
  } finally { await f.context.close(); }
});

test('repeated expiration cannot cause an unlimited automatic checkbox loop', async () => {
  const f = await checkboxFixture({ expireAlways: true });
  const previous = process.env.GOOGLE_HEADLESS;
  try {
    process.env.GOOGLE_HEADLESS = '1';
    assert.equal(await google.waitForGoogle(f.page, 'desktop'), false);
    assert.equal(await f.page.evaluate(() => window.clicks), 2);
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_HEADLESS; else process.env.GOOGLE_HEADLESS = previous;
    await f.context.close();
  }
});

test('mobile result structures and hidden CAPTCHA remnants confirm as actual results', async () => {
  const f = await fixture();
  try {
    for (const markup of [
      '<main role="main"><a href="https://target.test/page"><div role="heading">Title</div></a></main>',
      '<div id="rso"><h3><a href="https://target.test/page">Title</a></h3></div>',
      '<div id="main"><a href="https://target.test/page"><div class="BNeawe vvjwJb">Title</div></a></div>',
    ]) {
      await f.page.setContent(markup + '<div id="recaptcha" style="display:none">Old widget</div>');
      const state = await google.readSearchPage(f.page);
      assert.equal(state.resultCount, 1);
      assert.equal(google.confirmedSearchPage(state, 1, 'fixture'), true);
      assert.equal(await google.hasGoogleChallenge(f.page), false);
    }
  } finally { await f.context.close(); }
});

test('equivalent query whitespace/case confirms but a different query is diagnosed', () => {
  const state = { url: 'https://www.google.com/search/?q=Fixture%20%20test', ready: 'complete', signature: 'https://target.test/' };
  assert.equal(google.confirmedSearchPage(state, 1, ' fixture\u00a0test '), true);
  assert.deepEqual(google.searchPageProblems(state, 1, 'different'), ['query-mismatch']);
  assert.ok(google.searchPageProblems({ ...state, signature: '' }, 1, 'fixture test').includes('no-organic-links'));
});

test('post-CAPTCHA results wait for delayed mobile markup instead of stopping the query', async () => {
  const f = await fixture();
  try {
    await f.page.setContent('<main role="main">Loading</main><script>setTimeout(()=>{document.querySelector("main").innerHTML=\'<a href="https://target.test/page"><div role="heading">Loaded result</div></a>\'},350)</script>');
    const result = await google.waitForSearchResults(f.page, 1, 'fixture', { timeoutMs: 2000, pollMs: 50 });
    assert.equal(result.ok, true);
    assert.equal(result.state.resultCount, 1);
    assert.equal(f.page.isClosed(), false);
  } finally { await f.context.close(); }
});

test('mobile results use native touch swipes to discover a lazy link then tap and arrive as SEARCH', async () => {
  const f = await fixture('normal', true);
  const nativeEvents = [];
  f.page.on('console', message => {
    if (message.text().startsWith('fixture-pointer:')) nativeEvents.push(message.text());
  });
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  try {
    await f.page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{height:3000px;margin:0}a{display:block;font-size:24px;padding:16px}#lazy-result{position:absolute;top:1350px;left:10px;width:300px}</style>
      <main role="main"><a href="https://result.test/other"><div role="heading">Other result</div></a></main>
      <script>document.addEventListener('pointerdown',e=>console.log('fixture-pointer:'+e.pointerType));
      window.addEventListener('scroll',()=>{if(scrollY>200&&!document.getElementById('lazy-result')){
        document.querySelector('main').insertAdjacentHTML('beforeend','<a id="lazy-result" href="https://target.test/page"><div role="heading">Target result</div></a>');
      }});</script>`);
    assert.equal(await f.page.$('#lazy-result'), null);
    const result = await google.scanGoogleResults(f.page, 'target.test', 'mobile', {
      maxSwipes: 10, findTarget: find, pause: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 100))),
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), 'https://target.test/page');
    assert.ok(nativeEvents.filter(value => value === 'fixture-pointer:touch').length >= 2);
    assert.equal(nativeEvents.includes('fixture-pointer:mouse'), false);
  } finally { await f.context.close(); }
});

test('query resumes after verification, waits for mobile results, swipes and taps without a new search navigation', async () => {
  const f = await fixture('normal', true);
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  let scans = 0;
  try {
    const result = await flow([], {
      searchViaForm: async page => {
        await page.goto(base);
        await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
          <style>body{height:2600px;margin:0}a{display:block;font-size:24px;padding:16px}#target{position:absolute;top:1300px;left:10px;width:300px}</style>
          <div id="recaptcha" style="display:none">Old widget</div><main role="main">Loading results</main>
          <script>setTimeout(()=>{document.querySelector('main').innerHTML='<a id="target" href="https://target.test/page"><div role="heading">Target</div></a>'},300)</script>`);
        return true;
      },
      scanGoogleResults: async (page, domain, device) => {
        scans++;
        return google.scanGoogleResults(page, domain, device, { findTarget: find, pause: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 100))) });
      },
      redactSensitive: value => value,
    })({ newPage: async () => f.page }, {}, 'fixture', 'target.test', 'mobile');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'search');
    assert.equal(scans, 1);
    assert.equal(f.requested.filter(url => new URL(url).pathname === '/search').length, 2); // initial fixture and form navigation only
    assert.equal(f.page.isClosed(), true);
  } finally { await f.context.close(); }
});

test('37 headings with zero structured links still allow scanning the verified Google query', async () => {
  const f = await fixture();
  try {
    await f.page.setContent(Array.from({ length: 37 }, (_, index) => `<section><h3>Result ${index}</h3><p>Snippet</p></section>`).join(''));
    const state = await google.readSearchPage(f.page);
    assert.equal(state.headingCount, 37);
    assert.equal(state.resultCount, 0);
    assert.equal(state.evidence, 'headings');
    assert.equal(google.confirmedSearchPage(state, 1, 'fixture'), true);
    assert.equal(google.confirmedSearchPage(state, 1, 'wrong query'), false);
  } finally { await f.context.close(); }
});

test('Google url wrappers with both query text and url use the actual destination', () => {
  const href = 'https://www.google.com/url?q=search+text&url=https%3A%2F%2Ftarget.test%2Fpage';
  assert.equal(google.resultDestination(href), 'https://target.test/page');
});

test('display-contents anchors tap their visible heading and retain SEARCH attribution', async () => {
  const f = await fixture('normal', true);
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  try {
    await f.page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><a style="display:contents" href="https://target.test/page"><h3 style="display:contents"><span>Target</span></h3></a>');
    assert.equal((await google.readSearchPage(f.page)).resultCount, 1);
    const result = await find(f.page, 'target.test', 'mobile');
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), 'https://target.test/page');
  } finally { await f.context.close(); }
});

test('post-CAPTCHA 37-heading layout with a separate plain link swipes and opens the actual target', async () => {
  const f = await fixture('normal', true);
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  let scans = 0;
  try {
    const result = await flow([], {
      searchViaForm: async page => {
        await page.goto(base);
        await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
          <style>body{height:3000px;margin:0}h3{font-size:12px;margin:0}a{display:block;padding:16px;font-size:24px}#plain-target{position:absolute;top:1450px;left:10px;width:300px}</style>
          ${Array.from({ length: 37 }, (_, index) => `<h3>Result ${index}</h3>`).join('')}
          <a id="plain-target" href="https://target.test/page"><span>Website</span></a>`);
        assert.equal((await google.readSearchPage(page)).resultCount, 0);
        return true;
      },
      scanGoogleResults: async (page, domain, device) => {
        scans++;
        return google.scanGoogleResults(page, domain, device, { findTarget: find, pause: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 100))) });
      },
      redactSensitive: value => value,
    })({ newPage: async () => f.page }, {}, 'fixture', 'target.test', 'mobile');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'search');
    assert.equal(scans, 1);
    assert.equal(f.requested.filter(url => new URL(url).pathname === '/search').length, 2);
  } finally { await f.context.close(); }
});

async function abortedSearchFixture(mode) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const desired = 'https://www.google.ru/search?q=fixture&attempt=1';
  let attempts = 0;
  let followup = Promise.resolve();
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/search' && url.searchParams.has('attempt')) {
      attempts++;
      if (mode === 'always-abort' || attempts === 1) {
        request.abort('aborted');
        if (mode !== 'always-abort') {
          const destination = mode === 'wrong-query'
            ? 'https://www.google.ru/search?q=different&landed=1'
            : mode === 'captcha'
              ? 'https://www.google.ru/sorry/index?continue=' + encodeURIComponent(base)
              : base + '&landed=1';
          followup = new Promise((resolve, reject) => setTimeout(() => page.goto(destination).then(resolve, reject), 40));
        }
        return;
      }
    }
    const body = url.pathname.startsWith('/sorry')
      ? '<form id="captcha-form"><div id="recaptcha">Challenge fixture</div></form>'
      : url.pathname === '/search' ? '<a href="https://target.test/page"><h3>Actual result</h3></a>' : '<form><input name="q"></form>';
    request.respond({ contentType: 'text/html; charset=utf-8', body });
  });
  await page.goto('https://www.google.ru/');
  return { context, page, desired, attempts: () => attempts, followup: () => followup };
}

test('ERR_ABORTED with a committed search redirect continues on the loaded results without resubmitting', async () => {
  const f = await abortedSearchFixture('results');
  try {
    assert.equal(await google.openGoogleSearch(f.page, f.desired, 'fixture', { settleMs: 2000 }), null);
    await f.followup();
    assert.equal(f.attempts(), 1);
    assert.equal(google.confirmedSearchPage(await google.readSearchPage(f.page), 1, 'fixture'), true);
  } finally { await f.context.close(); }
});

test('ERR_ABORTED leading to the matching CAPTCHA remains available to the normal CAPTCHA handler', async () => {
  const f = await abortedSearchFixture('captcha');
  try {
    assert.equal(await google.openGoogleSearch(f.page, f.desired, 'fixture', { settleMs: 2000 }), null);
    await f.followup();
    assert.equal(f.attempts(), 1);
    assert.equal(await google.hasGoogleChallenge(f.page), true);
    assert.equal((await google.waitForGoogleLanding(f.page, 'fixture', { timeoutMs: 0 })).kind, 'captcha');
    assert.equal(await google.waitForGoogleLanding(f.page, 'wrong query', { timeoutMs: 0 }), null);
  } finally { await f.context.close(); }
});

test('cancelled search with a different query is rejected and retried once to the requested query', async () => {
  const f = await abortedSearchFixture('wrong-query');
  try {
    await google.openGoogleSearch(f.page, f.desired, 'fixture', { settleMs: 250 });
    await f.followup();
    assert.equal(f.attempts(), 2);
    assert.equal(google.confirmedSearchPage(await google.readSearchPage(f.page), 1, 'fixture'), true);
  } finally { await f.context.close(); }
});

test('repeated ERR_ABORTED is bounded and Chrome error documents cannot count as search results', async () => {
  const f = await abortedSearchFixture('always-abort');
  try {
    await assert.rejects(google.openGoogleSearch(f.page, f.desired, 'fixture', { settleMs: 50 }), error => {
      assert.equal(error.searchNavigationAborted, true);
      return /ERR_ABORTED/.test(error.message);
    });
    assert.equal(f.attempts(), 2);
    assert.equal(await google.waitForGoogleLanding(f.page, 'fixture', { timeoutMs: 0 }), null);
  } finally { await f.context.close(); }
});

test('checkbox input waits until the iframe initialization script has loaded', async () => {
  const f = await checkboxFixture({ initDelayMs: 1200 });
  try {
    assert.equal(await google.tryClickGoogleCheckbox(f.page, 'desktop'), 'clicked');
    await f.page.waitForFunction(() => window.clicks === 1, { timeout: 3000 });
    assert.equal(await f.page.evaluate(() => window.clicks), 1);
  } finally { await f.context.close(); }
});

test('any internal URL and subdomain belong to the configured target while lookalike domains do not', () => {
  for (const href of ['https://target.test/catalog/car-42?brand=BMW#details', 'https://www.target.test/articles/import/', 'https://shop.target.test/product/42']) {
    assert.equal(matchesTarget(href, 'target.test'), true);
  }
  assert.equal(matchesTarget('https://target.test.attacker.test/catalog/car-42', 'target.test'), false);
  assert.equal(google.resultDestination('https://www.google.com/url?url=https%3A%2F%2Ftarget.test%2Fcatalog%2Fcar-42%3Fbrand%3DBMW%23details'), 'https://target.test/catalog/car-42?brand=BMW#details');
});

test('an internal target already scrolled above the viewport is found and tapped without another results page', async () => {
  const f = await fixture('normal', true);
  const destination = 'https://target.test/catalog/car-42?brand=BMW#details';
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  try {
    await f.page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{height:4000px;margin:0}a{display:block;padding:16px;font-size:24px}#internal-result{position:absolute;top:350px;left:10px;width:300px}</style>
      <div id="search"><a id="internal-result" href="${destination}"><h3>Internal product page</h3></a></div>`);
    await f.page.evaluate(() => scrollTo(0, 950));
    assert.ok(await f.page.$eval('#internal-result', el => el.getBoundingClientRect().bottom < 0));
    const result = await find(f.page, 'target.test', 'mobile');
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), destination);
    assert.equal(f.requested.filter(url => new URL(url).pathname === '/search').length, 1);
  } finally { await f.context.close(); }
});

test('an offscreen deep-page Google result is reached before pagination and retains its path and query', async () => {
  const f = await fixture('normal', true);
  const destination = 'https://target.test/articles/import-cars/?region=kazan';
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  try {
    await f.page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{height:3000px;margin:0}a{display:block;padding:16px;font-size:24px}#deep-result{position:absolute;top:1100px;left:10px;width:300px}</style>
      <h3>Other result</h3><a id="deep-result" href="https://www.google.com/url?url=${encodeURIComponent(destination)}"><span>Internal article</span></a>`);
    const result = await google.scanGoogleResults(f.page, 'target.test', 'mobile', { maxSwipes: 0, findTarget: find });
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), destination);
  } finally { await f.context.close(); }
});

test('live Google goto wrappers expose root and internal target URLs without accepting non-web destinations', () => {
  assert.equal(google.resultDestination('https://www.google.com/goto?url=https%3A%2F%2Fhaibomotor.ru%2F'), 'https://haibomotor.ru/');
  assert.equal(google.resultDestination('https://www.google.com/goto?url=https%3A%2F%2Fhaibomotor.ru%2Fcatalog%2Fmotor%3Fid%3D42'), 'https://haibomotor.ru/catalog/motor?id=42');
  assert.equal(google.resultDestination('https://www.google.com/goto?url=javascript%3Aalert(1)'), '');
});

test('Google goto target on page one is recognized and tapped as SEARCH without pagination', async () => {
  const f = await fixture('normal', true);
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {}, gotoWithRetry: (page, url) => page.goto(url),
  });
  try {
    await f.page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><a href="https://www.google.com/goto?url=https%3A%2F%2Ftarget.test%2Fcatalog%2F42" data-ctpacw="1"><div role="heading">Target</div></a>');
    assert.equal((await google.readSearchPage(f.page)).resultCount, 1);
    const result = await google.scanGoogleResults(f.page, 'target.test', 'mobile', { maxSwipes: 0, findTarget: find });
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), 'https://target.test/catalog/42');
    assert.equal(f.requested.filter(value => new URL(value).pathname === '/search').length, 1);
  } finally { await f.context.close(); }
});

test('opaque Google redirect matches its displayed domain and rejects misleading destinations', () => {
  const opaque = 'https://www.google.com/goto?url=OpaqueFixtureToken';
  assert.equal(google.opaqueResultMatches(opaque, ['https://haibomotor.ru › catalog'], 'haibomotor.ru'), true);
  assert.equal(google.opaqueResultMatches(opaque, ['haibomotor.ru › catalog'], 'haibomotor.ru'), true);
  assert.equal(google.opaqueResultMatches(opaque, ['https://haibomotor.ru.attacker.test'], 'haibomotor.ru'), false);
  assert.equal(google.opaqueResultMatches(opaque, ['Buy at haibomotor.ru'], 'haibomotor.ru'), false);
  assert.equal(google.opaqueResultMatches('https://www.google.com/goto?url=https://other.test', ['https://haibomotor.ru'], 'haibomotor.ru'), false);
  assert.equal(google.opaqueResultMatches('https://www.google.com/goto?url=javascript:alert(1)', ['https://haibomotor.ru'], 'haibomotor.ru'), false);
});

test('opaque redirect is tapped on first page and actual internal arrival is SEARCH', async () => {
  const f = await fixture('normal', true);
  const code = source.slice(source.indexOf('async function findAndVisitTarget('), source.indexOf('async function scanGoogleResults('));
  const find = vm.runInNewContext(code + ';findAndVisitTarget', {
    ...google, matchesTarget, failedVisit, arrivalResult, followSearchLink, path,
    safeFilePart: value => value, console: { log() {} }, redactSensitive: value => value,
    humanizePage: async () => {}, visitSite: async () => {},
    gotoWithRetry: () => { throw new Error('Direct navigation must not be used'); },
  });
  try {
    f.page.removeAllListeners('request');
    f.page.on('request', request => {
      const url = new URL(request.url());
      f.requested.push(url.href);
      if (url.pathname === '/goto') return request.respond({ status: 302, headers: { location: 'https://target.test/catalog/42' } });
      return request.respond({ contentType: 'text/html', body: '<h1>Internal target page</h1>' });
    });
    await f.page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><a href="https://www.google.com/goto?url=OpaqueFixtureToken"><cite>https://target.test › catalog</cite><div role="heading">Target product</div></a>');
    const result = await find(f.page, 'target.test', 'mobile');
    assert.equal(result.source, 'search');
    assert.equal(f.page.url(), 'https://target.test/catalog/42');
    assert.equal(f.requested.filter(value => new URL(value).pathname === '/search').length, 1);
  } finally { await f.context.close(); }
});
