const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const puppeteer = require('puppeteer');
const vision = require('../google-vision');
const { hasGoogleChallenge } = require('../google_search_visit');
let browser, server, endpoint;
const received = [];
before(async () => {
  server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ models: [{ name: 'fixture' }], data: [{ id: 'fixture' }] }));
    let body = '';
    for await (const part of req) body += part;
    const request = JSON.parse(body);
    received.push(request);
    const schema = request.response_format?.schema || request.format;
    const content = JSON.stringify(schema?.properties?.match ? { match: true, certain: true } : { tiles: [2], verify: false, unsure: false });
    res.end(JSON.stringify(req.url.startsWith('/v1/') ? { choices: [{ message: { content } }] } : { message: { content } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(async () => { if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve)); });
const config = () => ({ enabled: true, tileCheck: false, url: endpoint, model: 'fixture', timeoutMs: 2000, budgetMs: 10000, maxRounds: 5 });

test('vision decisions reject out-of-grid actions, malformed answers and conflicting verify', () => {
  assert.deepEqual(vision.validateDecision({ tiles: [1, 1, 9], verify: false, unsure: false }, 9).tiles, [1, 9]);
  assert.deepEqual(vision.validateDecision({ tiles: [16], verify: false, unsure: false }, 16).tiles, [16]);
  for (const value of [{ tiles: [0], verify: false, unsure: false }, { tiles: [10], verify: false, unsure: false },
    { tiles: ['2'], verify: false, unsure: false }, { tiles: [2], verify: true, unsure: false }, { tiles: [], verify: 'yes', unsure: false }]) {
    assert.throws(() => vision.validateDecision(value, 9));
  }
});

test('vision recognizes only trusted Enterprise/api2 challenge iframe URLs', () => {
  assert.equal(vision.isChallengeFrame('https://www.google.com/recaptcha/enterprise/bframe?k=fixture'), true);
  assert.equal(vision.isChallengeFrame('https://www.recaptcha.net/recaptcha/api2/bframe'), true);
  assert.equal(vision.isChallengeFrame('https://google.com.attacker.test/recaptcha/api2/bframe'), false);
  assert.equal(vision.isChallengeFrame('https://www.google.com/recaptcha/api2/anchor'), false);
});

test('both local Ollama and OpenAI-compatible APIs receive cropped PNG bytes and parse checked actions', async () => {
  for (const provider of ['ollama', 'openai']) {
    const settings = { ...config(), provider };
    await vision.ensureVisionService(settings);
    assert.deepEqual(await vision.askVision(settings, Buffer.from('fixture-png'), 'red squares', 9), { tiles: [2], verify: false, unsure: false });
    const request = received.at(-1);
    assert.equal(request.model, 'fixture');
    const message = request.messages[0];
    if (provider === 'ollama') assert.equal(Buffer.from(message.images[0], 'base64').toString(), 'fixture-png');
    else assert.equal(message.content[1].image_url.url, 'data:image/png;base64,' + Buffer.from('fixture-png').toString('base64'));
  }
});

test('disabled vision makes no requests and endpoint failures return a manual fallback', async () => {
  assert.deepEqual(await vision.solveGoogleImages({}, 'desktop', { config: { enabled: false } }), { attempted: false, reason: 'disabled' });
  const logs = [];
  const result = await vision.solveGoogleImages({}, 'desktop', { config: { ...config(), url: 'http://127.0.0.1:1' }, log: line => logs.push(line) });
  assert.equal(result.reason, 'vision-error');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes('manual'), true);
});

async function fixture(mobile = false) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: mobile ? 390 : 1280, height: 800, isMobile: mobile, hasTouch: mobile });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    let body;
    if (url.pathname.endsWith('/bframe')) {
      body = '<style>td{width:70px;height:70px;background:#eeaaaa}.rc-imageselect-tileselected{background:#4488ff}</style>' +
        '<div class="rc-imageselect-desc-wrapper">Select all red squares</div><table class="rc-imageselect-table-33">' +
        [0, 1, 2].map(row => '<tr>' + [1, 2, 3].map(col => `<td class="rc-imageselect-tile" onclick="this.classList.add('rc-imageselect-tileselected');window.clicked=(window.clicked||0)+1">${row * 3 + col}</td>`).join('') + '</tr>').join('') +
        `</table><button id="recaptcha-verify-button" onclick="window.verified=(window.verified||0)+1;parent.postMessage('clear','*')">Verify</button>`;
    } else if (url.pathname.startsWith('/sorry')) {
      body = '<meta name="viewport" content="width=device-width,initial-scale=1"><form id="captcha-form"></form>' +
        '<iframe width="330" height="400" src="https://www.google.com/recaptcha/enterprise/bframe"></iframe>' +
        '<script>window.addEventListener("message",e=>{if(e.data==="clear")location.href="https://www.google.ru/search?q=fixture"})</script>';
    } else body = '<div id="search"><a href="https://result.test"><h3>Fixture</h3></a></div>';
    request.respond({ contentType: 'text/html', body });
  });
  await page.goto('https://www.google.ru/sorry/index', { waitUntil: 'load' });
  return { context, page, frame: page.frames().find(frame => vision.isChallengeFrame(frame.url())) };
}

test('cropped 3x3 challenge drives native desktop/mobile selection, verification and actual clearance', async () => {
  for (const mobile of [false, true]) {
    const f = await fixture(mobile);
    let calls = 0;
    const logs = [];
    try {
      const result = await vision.solveGoogleImages(f.page, mobile ? 'mobile' : 'desktop', {
        config: config(), isCleared: async () => !await hasGoogleChallenge(f.page), sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 80))),
        log: message => logs.push(message), request: async (_, image, instruction, count) => {
          assert.equal(image.subarray(1, 4).toString(), 'PNG');
          assert.equal(count, 9);
          assert.match(instruction, /red squares/);
          calls++;
          if (calls === 1) return { tiles: [2], verify: false, unsure: false };
          const clicked = await f.frame.evaluate(() => window.clicked);
          assert.equal(clicked, 1);
          return { tiles: [], verify: true, unsure: false };
        },
      });
      assert.equal(result.cleared, true, JSON.stringify({ result, calls, mobile, logs }));
      assert.ok(calls >= 2 && calls <= 5);
      assert.equal(f.page.isClosed(), false);
    } finally { await f.context.close(); }
  }
});

test('changed screenshot during inference discards stale actions and uncertainty leaves manual control', async () => {
  const f = await fixture();
  let calls = 0;
  try {
    const result = await vision.solveGoogleImages(f.page, 'desktop', {
      config: config(), isCleared: async () => false, sleep: async () => {}, log: () => {},
      request: async () => {
        calls++;
        if (calls === 1) {
          await f.frame.$eval('.rc-imageselect-tile', el => { el.textContent = 'Changed'; });
          return { tiles: [2], verify: false, unsure: false };
        }
        return { tiles: [], verify: false, unsure: true };
      },
    });
    assert.equal(result.reason, 'model-uncertain');
    assert.equal(calls, 2);
    assert.equal(await f.frame.evaluate(() => window.clicked || 0), 0);
    assert.equal(f.page.isClosed(), false);
  } finally { await f.context.close(); }
});

test('per-cell API sends both context and the crop as separate images', async () => {
  for (const provider of ['ollama', 'openai']) {
    const answer = await vision.askTileVision({ ...config(), provider }, Buffer.from('grid'), Buffer.from('crop'), 'cars', 3, 9, 2000);
    assert.deepEqual(answer, { match: true, certain: true });
    const message = received.at(-1).messages[0];
    if (provider === 'ollama') assert.deepEqual(message.images.map(value => Buffer.from(value, 'base64').toString()), ['grid', 'crop']);
    else assert.equal(message.content.filter(part => part.type === 'image_url').length, 2);
  }
});

test('individual cell checking controls actual indices, skips selected cells and caches unchanged pictures', async () => {
  const f = await fixture();
  try {
    const snapshot = await vision.readChallenge(f.frame, true);
    let calls = 0;
    const requestTile = async (_, grid, crop, instruction, number) => {
      calls++;
      assert.equal(grid.subarray(1, 4).toString(), 'PNG');
      assert.equal(crop.subarray(1, 4).toString(), 'PNG');
      return { match: number === 3 || number === 8, certain: true };
    };
    const cache = new Map();
    const options = { deadline: Date.now() + 15000, log: () => {}, requestTile };
    const first = await vision.classifyChallengeTiles(config(), f.frame, snapshot, cache, options);
    assert.deepEqual(first, { tiles: [3, 8], verify: false, unsure: false });
    assert.equal(calls, 9);
    await vision.classifyChallengeTiles(config(), f.frame, snapshot, cache, options);
    assert.equal(calls, 9);
    const selected = { ...snapshot, selectedCells: [3, 8] };
    assert.deepEqual(await vision.classifyChallengeTiles(config(), f.frame, selected, cache, options), { tiles: [], verify: true, unsure: false });
  } finally { await f.context.close(); }
});

test('uncertain cell classification cannot automatically verify an empty selection', async () => {
  const f = await fixture();
  try {
    const snapshot = await vision.readChallenge(f.frame, true);
    const result = await vision.classifyChallengeTiles(config(), f.frame, snapshot, new Map(), {
      deadline: Date.now() + 10000, log: () => {}, requestTile: async () => ({ match: false, certain: false }),
    });
    assert.deepEqual(result, { tiles: [], verify: false, unsure: true });
  } finally { await f.context.close(); }
});

test('loading tiles wait for stable snapshots before inference', async () => {
  const f = await fixture();
  try {
    await f.frame.$eval('.rc-imageselect-tile', el => {
      el.classList.add('rc-imageselect-dynamic-selected');
      setTimeout(() => { el.classList.remove('rc-imageselect-dynamic-selected'); el.textContent = 'New image'; }, 250);
    });
    assert.equal(await vision.readChallenge(f.frame), null);
    const state = await vision.stableChallenge(f.frame, ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 30))), { timeoutMs: 3000, stableMs: 100 });
    assert.equal(state.count, 9);
    assert.ok(state.image.length > 0);
  } finally { await f.context.close(); }
});

test('missed native input is observed before one DOM fallback confirms the intended cell', async () => {
  const f = await fixture(true);
  const original = f.frame.$$.bind(f.frame);
  try {
    let nativeAttempts = 0;
    f.frame.$$ = async selector => {
      const controls = await original(selector);
      if (selector === '.rc-imageselect-tile') controls[1].tap = async () => { nativeAttempts++; };
      return controls;
    };
    const result = await vision.clickChallengeCell(f.page, f.frame, 1, 'mobile', ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 50))));
    assert.equal(result.reason, 'dom-confirmed');
    assert.equal(nativeAttempts, 1);
    assert.equal(await f.frame.evaluate(() => window.clicked), 1);
  } finally { await f.context.close(); }
});

test('Google expiry during inference discards the action before any image click', async () => {
  const f = await fixture();
  let expired = false;
  try {
    const result = await vision.solveGoogleImages(f.page, 'desktop', {
      config: config(), isCleared: async () => false, isExpired: async () => expired,
      sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 50))), log: () => {},
      request: async () => { expired = true; return { tiles: [2], verify: false, unsure: false }; },
    });
    assert.equal(result.reason, 'captcha-expired');
    assert.equal(await f.frame.evaluate(() => window.clicked || 0), 0);
    assert.equal(f.page.isClosed(), false);
    expired = false;
    let tileCalls = 0;
    const decision = await vision.classifyChallengeTiles(config(), f.frame, await vision.readChallenge(f.frame, true), new Map(), {
      deadline: Date.now() + 5000, log: () => {}, isExpired: async () => expired,
      requestTile: async () => { tileCalls++; expired = true; return { match: true, certain: true }; },
    });
    assert.equal(decision.expired, true);
    assert.equal(tileCalls, 1);
  } finally { await f.context.close(); }
});
