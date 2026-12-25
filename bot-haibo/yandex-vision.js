// Local Qwen3-VL vision solving of the Yandex SmartCaptcha image grid (parity
// with google-vision.js): only the cropped challenge images leave the browser.
// The Yandex image-wall DOM is not fixed (the probe corpus carried no captcha
// markup), so cell, instruction and verify discovery below is defensive:
// captcha-scoped class candidates are trusted only after they prove a square
// grid of equal-size tiles; rc-imageselect is never assumed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// Shared with the Google path: GOOGLE_VISION_* env and config/google-vision.json.
const VISION_CONFIG_PATH = process.env.GOOGLE_VISION_CONFIG_PATH || path.join(__dirname, 'config', 'google-vision.json');
const VISION_DEFAULT_URL = process.env.GOOGLE_VISION_URL || 'http://127.0.0.1:11435';
const VISION_DEFAULT_MODEL = process.env.GOOGLE_VISION_MODEL || 'qwen3-vl:32b-instruct';
const VISION_TIMEOUT_MS = Number(process.env.GOOGLE_VISION_TIMEOUT_MS || 60000);
const VISION_MAX_ROUNDS = Number(process.env.GOOGLE_VISION_MAX_ROUNDS || 12);
const VISION_BUDGET_MS = Number(process.env.GOOGLE_VISION_BUDGET_MS || 180000);

function loadVisionConfig() {
  let saved = {};
  try {
    if (fs.existsSync(VISION_CONFIG_PATH)) saved = JSON.parse(fs.readFileSync(VISION_CONFIG_PATH, 'utf8'));
  } catch { /* A missing or invalid config falls back to safe defaults. */ }
  return {
    enabled: process.env.GOOGLE_VISION_ENABLED === undefined ? saved.enabled === true : /^(1|true)$/i.test(process.env.GOOGLE_VISION_ENABLED),
    url: process.env.GOOGLE_VISION_URL || saved.url || VISION_DEFAULT_URL,
    model: process.env.GOOGLE_VISION_MODEL || saved.model || VISION_DEFAULT_MODEL,
    provider: saved.provider || 'ollama',
    sshHost: saved.sshHost || '',
    tileCheck: saved.tileCheck !== false,
    timeoutMs: Number(process.env.GOOGLE_VISION_TIMEOUT_MS || saved.timeoutMs || VISION_TIMEOUT_MS),
    maxRounds: Number(process.env.GOOGLE_VISION_MAX_ROUNDS || saved.maxRounds || VISION_MAX_ROUNDS),
    budgetMs: Number(process.env.GOOGLE_VISION_BUDGET_MS || saved.budgetMs || VISION_BUDGET_MS),
  };
}

async function ensureVisionService(config) {
  const url = new URL(config.url);
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid vision service URL');
  const health = async () => {
    const response = await fetch(new URL(config.provider === 'openai' ? '/v1/models' : '/api/tags', url), { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('Vision service health check failed');
    const body = await response.json();
    const models = config.provider === 'openai' ? body.data : body.models;
    if (!models?.some(model => model.name === config.model || model.model === config.model || model.id === config.model)) throw new Error('Configured vision model is not installed');
  };
  try { await health(); return; } catch (error) {
    if (!config.sshHost || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '11435') throw error;
  }
  if (!/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+$/.test(config.sshHost)) throw new Error('Invalid vision SSH host');
  await new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-fNT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=30',
      '-L', '127.0.0.1:11435:127.0.0.1:11435', config.sshHost], { stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Vision SSH tunnel timeout')); }, 15000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    // An already established tunnel can win a concurrent bind; health below decides.
    child.on('exit', () => { clearTimeout(timer); resolve(); });
  });
  await health();
}
function validateDecision(value, count) {
  if (!value || !Array.isArray(value.tiles) || typeof value.verify !== 'boolean' || typeof value.unsure !== 'boolean') throw new Error('Invalid vision response shape');
  if (value.tiles.length > count || value.tiles.some(n => !Number.isInteger(n) || n < 1 || n > count)) throw new Error('Vision response contains invalid cell numbers');
  if (value.verify && value.tiles.length) throw new Error('Vision response cannot click cells and verify simultaneously');
  return { tiles: [...new Set(value.tiles)], verify: value.verify, unsure: value.unsure };
}

async function askVision(config, image, instruction, count, timeoutMs = config.timeoutMs) {
  const prompt = `Inspect this ${Math.sqrt(count)} by ${Math.sqrt(count)} image grid. Task: ${instruction}. ` +
    `Number cells from 1 to ${count}, left to right, top to bottom. Identify matching objects, including partial objects. ` +
    'Cells already showing a blue/checked selected marker are selected: do not click them again. ' +
    'Return ONLY JSON {"tiles":[cell_numbers_to_click],"verify":false,"unsure":false}. ' +
    'If all matching cells are already selected, or there are no matching objects, return empty tiles and verify true. ' +
    'For dynamically replaced tiles, select matching objects currently visible, then inspect again. ' +
    'If the task is ambiguous or you cannot recognize the objects, set unsure true and do not guess.';
  const schema = { oneOf: [
    { type: 'object', properties: { tiles: { type: 'array', minItems: 1, maxItems: count,
      items: { type: 'integer', enum: Array.from({ length: count }, (_, index) => index + 1) } },
      verify: { const: false }, unsure: { const: false } }, required: ['tiles', 'verify', 'unsure'], additionalProperties: false },
    { type: 'object', properties: { tiles: { type: 'array', maxItems: 0, items: { type: 'integer' } },
      verify: { type: 'boolean' }, unsure: { type: 'boolean' } }, required: ['tiles', 'verify', 'unsure'], additionalProperties: false },
  ] };
  return validateDecision(await visionJson(config, [image.toString('base64')], prompt, schema, timeoutMs), count);
}

async function visionJson(config, images, prompt, schema, timeoutMs) {
  const body = config.provider === 'openai' ? {
    model: config.model, stream: false, temperature: 0, max_tokens: 384, response_format: { type: 'json_object', schema },
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...images.map(image => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }))] }],
  } : { model: config.model, stream: false, format: schema, keep_alive: '5m',
    options: { temperature: 0, num_ctx: 4096, num_predict: 384 },
    messages: [{ role: 'user', images, content: prompt }] };
  const response = await fetch(new URL(config.provider === 'openai' ? '/v1/chat/completions' : '/api/chat', config.url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Vision API HTTP ${response.status}`);
  const result = await response.json();
  const raw = result.message?.content || result.choices?.[0]?.message?.content || '';
  const json = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  return JSON.parse(json);
}

async function askTileVision(config, grid, tile, instruction, number, count, timeoutMs) {
  const schema = { type: 'object', properties: { match: { type: 'boolean' }, certain: { type: 'boolean' } },
    required: ['match', 'certain'], additionalProperties: false };
  const answer = await visionJson(config, [grid.toString('base64'), tile.toString('base64')],
    `Task: ${instruction}. The FIRST image is the entire ${Math.sqrt(count)}x${Math.sqrt(count)} grid for context. ` +
    `The SECOND image is an enlarged view of cell ${number}. Decide ONLY whether this SECOND image contains the requested object. ` +
    'Count partial objects when the task requests them. Distinguish the actual requested object from similar objects, shadows and background. ' +
    'Do not choose a cell merely because the requested object exists elsewhere in the first image. ' +
    'Return JSON {"match":true_or_false,"certain":true_or_false}. Set certain false if the crop is ambiguous; do not guess.',
    schema, timeoutMs);
  if (typeof answer?.match !== 'boolean' || typeof answer?.certain !== 'boolean') throw new Error('Invalid tile classification');
  return answer;
}

// OCR for the Yandex text captcha: read the distorted text from the challenge
// image via Qwen3-VL and return the plain text (no quotes, no explanation).
async function solveYandexText(config, image, timeoutMs = config.timeoutMs) {
  const prompt = 'Read the text shown in this CAPTCHA image. Return ONLY the text exactly as it appears (letters and digits), preserving case, with no quotes and no extra words or explanation.';
  const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
  const answer = await visionJson(config, [image.toString('base64')], prompt, schema, timeoutMs);
  if (typeof answer?.text !== 'string' || !answer.text.trim()) throw new Error('Invalid OCR response');
  return answer.text.trim();
}
async function classifyChallengeTiles(config, frame, snapshot, cache, { deadline, log, requestTile = askTileVision, isExpired = async () => false }) {
  const cells = await frame.$$(snapshot.selector);
  const tiles = [];
  let uncertain = false;
  try {
    for (let index = 0; index < snapshot.count; index++) {
      if (await isExpired()) return { tiles: [], verify: false, unsure: true, expired: true };
      if (snapshot.selectedCells.includes(index + 1)) continue;
      if (Date.now() >= deadline) return { tiles: [], verify: false, unsure: true };
      const image = await cells[index].screenshot({ type: 'png' });
      // The grid hash keys the cache too: identical pixels under a new session
      // are only trustworthy while the very same grid signature still holds.
      const key = snapshot.hash + ':' + snapshot.instruction + ':' + crypto.createHash('sha256').update(image).digest('hex');
      let answer = cache.get(key);
      if (!answer) {
        answer = await requestTile(config, snapshot.image, image, snapshot.instruction, index + 1, snapshot.count,
          Math.max(1, Math.min(config.timeoutMs, deadline - Date.now())));
        if (answer.certain) cache.set(key, answer);
      }
      log(`Yandex vision: cell ${index + 1}: ${answer.certain ? (answer.match ? 'object found' : 'object absent') : 'uncertain'}.`);
      if (!answer.certain) uncertain = true;
      else if (answer.match) tiles.push(index + 1);
    }
    return { tiles, verify: !tiles.length && !uncertain, unsure: !tiles.length && uncertain };
  } finally { await Promise.all(cells.map(cell => cell.dispose().catch(() => {}))); }
}

function isChallengeFrame(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !/(?:^|\.)yandex\.(?:ru|com|by|kz|ua)$/i.test(url.hostname)) return false;
    return /showcaptcha|captcha/i.test(url.pathname) || /captcha|smart/i.test(url.search);
  } catch { return false; }
}

// DOM-only probe (no screenshots). Yandex widget markup is unknown, so trusted
// cells are captcha-scoped class tokens that validate as a square grid of
// equal-size visible tiles; loading is judged by media properties, not attrs.
async function probeChallenge(frame) {
  return frame.evaluate(() => {
    const clean = value => (value || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    };
    const stateOf = el => (/\b(?:selected|select|checked|active|chosen|picked|done)/i.test(el.getAttribute('class') || '') ||
      el.getAttribute('data-state') === 'checked' || el.getAttribute('aria-checked') === 'true') ? 'selected' : 'idle';
    const isLoading = el => [...el.querySelectorAll('img, canvas')].some(media => media.tagName === 'CANVAS'
      ? !media.width
      : !media.complete || !media.naturalWidth || /\b(?:loading|pending|dynamic|skeleton|placeholder)/i.test(media.getAttribute('class') || ''));
    const srcOf = el => [...el.querySelectorAll('img, canvas')].map(media => media.tagName === 'IMG'
      ? (media.currentSrc || media.src || '') : '').join(' ');
    const tokens = [];
    const seen = new Set();
    const widgets = [...document.querySelectorAll('[class*="aptcha"], [class*="APTCHA"], [class*="hallenge"]')];
    for (const widget of widgets.concat(widgets.map(el => el.parentElement).filter(Boolean))) {
      for (const name of (widget.getAttribute('class') || '').split(/\s+/)) if (name && !seen.has(name)) { seen.add(name); tokens.push(name); }
    }
    let best = null;
    for (const token of tokens.sort((a, b) => a.length - b.length)) {
      if (!/tile|cell|grid|item|box|photo|image|img|select/i.test(token)) continue;
      let list;
      try { list = [...document.querySelectorAll('.' + (window.CSS?.escape ? CSS.escape(token) : token))]; } catch { continue; }
      list = list.filter(visible);
      if (![4, 9, 16].includes(list.length) || new Set(list.map(el => el.tagName)).size !== 1) continue;
      const boxes = list.map(el => el.getBoundingClientRect());
      const widths = boxes.map(rect => rect.width);
      if (Math.max(...widths) - Math.min(...widths) > Math.max(...widths) * 0.25) continue;
      if (!boxes.every(rect => rect.height > 0 && rect.width / rect.height > 0.4 && rect.width / rect.height < 2.5)) continue;
      if (!list.some(el => el.querySelector('img, canvas'))) continue;
      const cells = list.map((el, index) => ({ n: index + 1, src: srcOf(el).trim(), state: stateOf(el), loading: isLoading(el) }));
      best = { selector: '.' + token, count: list.length,
        instruction: widgets.map(widget => clean(widget.textContent)).find(text => text.length > 3 && text.length < 300),
        signature: JSON.stringify({ token, cells }), selectedCells: cells.filter(cell => cell.state === 'selected').map(cell => cell.n),
        loading: cells.some(cell => cell.loading) };
      break;
    }
    return best;
  });
}
async function readChallenge(frame, { screenshot = true } = {}) {
  const info = await probeChallenge(frame);
  if (!info) return null;
  let image = null;
  let hash = null;
  if (screenshot) {
    const cells = await frame.$$(info.selector);
    try {
      const boxes = await Promise.all(cells.map(cell => cell.boundingBox()));
      const targets = cells.map((cell, index) => ({ cell, box: boxes[index] })).filter(entry => entry.box);
      if (!targets.length) return null;
      image = await clipOf(frame.page(), targets.map(entry => entry.box));
      hash = crypto.createHash('sha256').update(info.signature).update(image ?? Buffer.alloc(0)).digest('hex');
    } finally { await Promise.all(cells.map(cell => cell.dispose().catch(() => {}))); }
    if (image && !image.length) return null;
  }
  return { ...info, image, hash };
}

async function clipOf(page, boxes) {
  const x = Math.floor(Math.min(...boxes.map(box => box.x)));
  const y = Math.floor(Math.min(...boxes.map(box => box.y)));
  const right = Math.ceil(Math.max(...boxes.map(box => box.x + box.width)));
  const bottom = Math.ceil(Math.max(...boxes.map(box => box.y + box.height)));
  if (!(right > x && bottom > y)) return null;
  return page.screenshot({ type: 'png', clip: { x, y, width: right - x, height: bottom - y } });
}

async function stableChallenge(frame, previous, { sleep, timeoutMs = 8000, stableMs = 600 }) {
  const deadline = Date.now() + timeoutMs;
  let unchangedSince = previous ? Date.now() : 0;
  while (Date.now() < deadline) {
    const snapshot = await readChallenge(frame, { screenshot: true });
    if (snapshot?.image && previous && snapshot.signature === previous.signature && snapshot.hash === previous.hash && Date.now() - unchangedSince >= stableMs) return snapshot;
    if (snapshot?.image) { unchangedSince = Date.now(); previous = snapshot; }
    else unchangedSince = 0;
    await sleep(200);
  }
  return null;
}

async function readCell(frame, selector, index) {
  return frame.evaluate(({ selector, index }) => {
    const el = document.querySelectorAll(selector)[index];
    if (!el) return null;
    return { selected: /\b(?:selected|checked|active|chosen|picked|done)/i.test(el.getAttribute('class') || '') ||
        el.getAttribute('data-state') === 'checked' || el.getAttribute('aria-checked') === 'true',
      pending: [...el.querySelectorAll('img, canvas')].some(media => media.tagName === 'IMG' ? (!media.complete || !media.naturalWidth) : !media.width),
      images: [...el.querySelectorAll('img')].map(img => img.currentSrc || img.src || '').join(' ') };
  }, { selector, index });
}

async function findVerifyControl(frame) {
  // A generic-widget page offers many overlapping captcha-scoped selectors for
  // the same button; distinct handles mean a genuinely ambiguous wall.
  const controls = [];
  for (const selector of ['[class*="aptcha"] button', '[class*="aptch"] button', '[class*="hallenge"] button',
    '[class*="aptcha"] [role="button"]', '[id*="erify"]', '[class*="erify"]', '[class*="ubmit"]']) {
    const stage = [];
    for (const control of await frame.$$(selector)) {
      const box = await control.boundingBox();
      if (box && box.width > 0 && box.height > 0 && !controls.some(seen => seen === control)) stage.push(control);
      else await control.dispose().catch(() => {});
    }
    for (const control of stage) controls.push(control);
    if (controls.length) break;
  }
  return { controls, ambiguous: controls.length > 1 };
}

async function clickChallengeCell(page, frame, selector, index, { device = 'desktop', sleep }) {
  // Reacquire each cell after replacements; never reuse a handle from an old grid.
  const controls = await frame.$$(selector);
  const control = controls[index];
  try {
    if (!control) return { ok: false, reason: 'cell-missing' };
    const before = await readCell(frame, selector, index);
    if (before.selected || before.pending) return { ok: true, reason: 'already-selected' };
    await page.bringToFront();
    await control.scrollIntoView();
    await sleep(300);
    const unobstructed = await control.evaluate(el => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.width > 0 && r.height > 0 && !!hit && el.contains(hit);
    });
    if (!unobstructed) return { ok: false, reason: 'cell-covered' };
    if (device === 'mobile') await control.tap(); else await control.click();
    const confirm = async () => {
      const end = Date.now() + 1200;
      do {
        const now = await readCell(frame, selector, index);
        if (now.selected || now.pending || now.images !== before.images) return true;
        await sleep(150);
      } while (Date.now() < end);
      return false;
    };
    if (await confirm()) return { ok: true, reason: 'native-confirmed' };
    // Native coordinates can be wrong on scaled layouts. Only fall back to a
    // DOM click when the same image is still unselected after the click.
    const current = await readCell(frame, selector, index);
    if (current.images !== before.images || current.pending || current.selected) return { ok: true, reason: 'native-confirmed' };
    await control.evaluate(el => el.click());
    return await confirm() ? { ok: true, reason: 'dom-confirmed' } : { ok: false, reason: 'cell-click-unconfirmed' };
  } finally { await Promise.all(controls.map(control => control.dispose().catch(() => {}))); }
}

// A probed frame is only trusted with a captcha-scoped cell selector, or with a
// bare tile/grid selector when its own URL is a verified captcha URL; a plain
// main-frame [class*=tile] grid is never mistaken for the wall.
function pickInlineChallengeFrame(frame, probe) {
  if (!probe?.selector) return undefined;
  return (/aptcha|hallenge/i.test(probe.selector) || isChallengeFrame(frame.url())) ? frame : undefined;
}
// Same budget/round discipline as solveGoogleImages: one grid analysis per
// round, per-cell verification requests in between, DOM re-checked for drift
// before every click, and every failure degrades to the manual Python solver.
async function solveYandexImages(page, { isCleared, isExpired = async () => false, sleep, log = console.log, device = 'desktop', config, request = askVision } = {}) {
  let attempted = false;
  try {
    config ??= loadVisionConfig();
    if (!config.enabled) return { attempted: false, reason: 'disabled' };
    const deadline = Date.now() + config.budgetMs;
    await ensureVisionService(config);
    let round = 1;
    let analyses = 0;
    const tileCache = new Map();
    let previous = null;
    while (round <= config.maxRounds && analyses < config.maxRounds * 3 && Date.now() < deadline) {
      if (page.isClosed()) return { attempted, reason: 'page-closed' };
      if (await isCleared()) return { attempted, cleared: true };
      if (await isExpired()) return { attempted, reason: 'captcha-expired' };
      const frames = await page.frames();
      let frame = null;
      let owner = null;
      for (const candidate of frames) {
        try { owner = await candidate.frameElement(); } catch { continue; }
        try {
          if (owner && !owner.isVisible()) continue;
          const probe = await probeChallenge(candidate).catch(() => null);
          if (!probe) continue;
          if (pickInlineChallengeFrame(candidate, probe)) { frame = candidate; break; }
        } finally {
          if (owner) await owner.dispose().catch(() => {});
          owner = null;
        }
      }
      if (!frame) { await sleep(500); continue; }
      const snapshot = await stableChallenge(frame, previous, { sleep, timeoutMs: Math.min(8000, Math.max(1, deadline - Date.now())) });
      if (!snapshot) { await sleep(500); continue; }
      previous = snapshot;
      attempted = true;
      analyses++;
      log(`Yandex vision: analyzing stable ${snapshot.count}-cell grid on DGX (action ${round}/${config.maxRounds}, snapshot ${analyses}).`);
      const instruction = `${snapshot.instruction || 'Select the tiles that match the task shown on the wall.'}\nCurrently selected cells (widget state): [${snapshot.selectedCells.join(',')}]. Do not return these cells again. If all matching objects are in these selected cells, return empty tiles and verify true.`;
      const decision = config.tileCheck !== false
        ? await classifyChallengeTiles(config, frame, snapshot, tileCache, { deadline, log, isExpired })
        : await request(config, snapshot.image, instruction, snapshot.count, Math.max(1, Math.min(config.timeoutMs, deadline - Date.now())));
      if (await isCleared()) return { attempted, cleared: true };
      if (await isExpired()) return { attempted, reason: 'captcha-expired' };
      const current = await readChallenge(frame, { screenshot: true });
      if (!current || current.signature !== snapshot.signature || current.hash !== snapshot.hash) {
        log('Yandex vision: challenge changed while analyzing; taking a new snapshot.');
        previous = current;
        continue;
      }
      if (decision.unsure) return { attempted, reason: 'model-uncertain' };
      let tiles = decision.tiles;
      if (!decision.verify && tiles.every(number => current.selectedCells.includes(number))) tiles = [];
      if (!tiles.length && !decision.verify) decision.verify = true;
      log(decision.verify ? 'Yandex vision: verifying selected cells.' : `Yandex vision: selecting cells ${tiles.join(',')}.`);
      if (!decision.verify) {
        if (!tiles.length) return { attempted, reason: 'no-action' };
        for (const number of tiles) {
          if (await isExpired()) return { attempted, reason: 'captcha-expired' };
          const result = await clickChallengeCell(page, frame, current.selector, number - 1, { device, sleep });
          log(`Yandex vision: cell ${number}: ${result.reason}.`);
          if (!result.ok) return { attempted, reason: result.reason };
        }
        round++;
        await sleep(500);
        continue;
      }
      const { controls, ambiguous } = await findVerifyControl(frame);
      try {
        if (ambiguous) return { attempted, reason: 'verify-button-ambiguous' };
        const control = controls[0];
        if (!control) return { attempted, reason: 'verify-button-missing' };
        await page.bringToFront();
        await control.scrollIntoView();
        await sleep(250);
        if (device === 'mobile') await control.tap(); else await control.click();
      } finally { await Promise.all(controls.map(control => control.dispose().catch(() => {}))); }
      round++;
      await sleep(1500);
    }
    return { attempted, reason: 'vision-budget-exhausted' };
  } catch (error) {
    try {
      if (!page.isClosed() && await isCleared()) return { attempted, cleared: true };
    } catch { /* Preserve the original failure and manual fallback. */ }
    // Do not log arbitrary response text, image data, URLs or session values.
    const detail = /^(Invalid vision response shape|Vision response contains invalid cell numbers|Vision response cannot click cells and verify simultaneously|Vision API HTTP \d+|Configured vision model is not installed|Vision service health check failed|Invalid vision service URL|Vision SSH tunnel timeout|Invalid vision SSH host)$/.test(error.message || '')
      ? error.message : (error.name || 'Error');
    log(`Yandex vision: stopped (${detail}); falling back to manual verification.`);
    // Debug: surface the real error (name + message + first stack frames).
    log(`  vision debug: ${error.name}: ${error.message}`);
    if (error.stack) log(`  vision stack: ${String(error.stack).split('\n').slice(1, 5).join(' | ')}`);
    return { attempted, reason: 'vision-error' };
  }
}

// Silhouette ("press in order") captcha: the picture has several clickable
// icons painted on it, and the instruction row below shows the REQUIRED order.
// The icons are NOT separate DOM buttons (the .CaptchaButton_view_clear nodes
// are the footer reload/audio/help controls), so we click pixel coordinates.
// We screenshot the image WRAPPER (which includes the painted icon layer, not
// just the photo in .TaskImage) and the order row, ask Qwen3-VL for normalized
// click coordinates, then click each point in order and submit.
async function solveYandexSilhouette(config, page, { isCleared, sleep, log = console.log, device = 'desktop' } = {}) {
  let attempted = false;
  try {
    const pick = async (selectors) => {
      for (const selector of selectors) {
        const el = await page.$(selector).catch(() => null);
        if (el) return el;
      }
      return null;
    };
    // Prefer the image wrapper (photo + painted icons). .TaskImage alone can
    // capture only the photo without the icon overlay, which makes the model
    // return a degenerate horizontal line of clicks.
    const imgEl = await pick(['.AdvancedCaptcha-ImageWrapper', '.TaskImage', '.AdvancedCaptcha-View', '.AdvancedCaptcha']);
    if (!imgEl) return { attempted: false, reason: 'no-silhouette' };
    const box = await imgEl.boundingBox().catch(() => null);
    if (!box || box.width < 10 || box.height < 10) {
      await imgEl.dispose().catch(() => {});
      return { attempted: false, reason: 'no-picture-box' };
    }
    const pictureBuf = await imgEl.screenshot({ type: 'png' }).catch(() => null);
    await imgEl.dispose().catch(() => {});
    if (!pictureBuf) return { attempted: false, reason: 'screenshot-failed' };
    // Prefer the task row (it holds the order icons); .AdvancedCaptcha-DescriptionText
    // is only the "Нажмите в таком порядке:" text with no icons.
    const orderEl = await pick(['.AdvancedCaptcha-SilhouetteTask', '.AdvancedCaptcha-DescriptionText']);
    const orderBuf = orderEl ? await orderEl.screenshot({ type: 'png' }).catch(() => null) : null;
    if (orderEl) await orderEl.dispose().catch(() => {});
    attempted = true;

    const schema = { type: 'object', properties: { clicks: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false } } }, required: ['clicks'], additionalProperties: false };

    const promptWithOrder = 'Yandex "press in order" captcha. ' +
      'The FIRST image is the clickable picture with several icons painted on it. ' +
      'The SECOND image is the instruction row: the text "Нажмите в таком порядке:" followed by icons in the REQUIRED click order (read left to right). ' +
      'There are EXACTLY as many icons in the picture as in the order row — count the icons in the SECOND image carefully. ' +
      'Return the click coordinates for the CENTER of each icon in the FIRST image, in the exact order shown in the SECOND image (left to right). ' +
      'Return EXACTLY one click per icon in the order row — do NOT skip, merge or add icons. ' +
      'Coordinates are normalized 0..1 relative to the FIRST image (x: 0 = left, 1 = right; y: 0 = top, 1 = bottom). ' +
      'Return ONLY JSON: {"clicks":[{"x":number,"y":number}, ...]}.';

    // A horizontal line (all y within a tight band) means the model could not
    // actually see the icons and just spread points across the width; such an
    // answer misses every target, so treat it as no answer and retry.
    const looksDegenerate = (clicks) => {
      if (!Array.isArray(clicks) || clicks.length < 2) return false;
      const ys = clicks.map(c => Math.max(0, Math.min(1, Number(c.y) || 0)));
      return Math.max(...ys) - Math.min(...ys) < 0.08;
    };

    // Up to 3 attempts; keep the first answer with >= 2 points that is not a
    // degenerate horizontal line.
    let answer = null;
    const maxAttempts = orderBuf ? 3 : 2;
    for (let attempt = 1; attempt <= maxAttempts && !answer; attempt++) {
      const images = orderBuf ? [pictureBuf.toString('base64'), orderBuf.toString('base64')] : [pictureBuf.toString('base64')];
      const prompt = orderBuf ? promptWithOrder :
        'Yandex "press in order" captcha. The image shows the clickable picture with several icons painted on it. ' +
        'Return the click coordinates for the CENTER of each icon, in a sensible reading order (left to right, top to bottom). ' +
        'Coordinates are normalized 0..1 (x: 0 = left, 1 = right; y: 0 = top, 1 = bottom). ' +
        'Return ONLY JSON: {"clicks":[{"x":number,"y":number}, ...]}.';
      const a = await visionJson(config, images, prompt, schema, config.timeoutMs).catch(() => null);
      if (Array.isArray(a?.clicks) && a.clicks.length >= 2 && !looksDegenerate(a.clicks)) answer = a;
    }
    if (!answer || !answer.clicks.length) return { attempted, reason: 'no-clicks' };

    log(`Yandex silhouette: clicking ${answer.clicks.length} points in order: ${JSON.stringify(answer.clicks.map(c => [Math.round((Number(c.x) || 0) * 100), Math.round((Number(c.y) || 0) * 100)]))}`);
    for (const c of answer.clicks) {
      const nx = Math.max(0, Math.min(1, Number(c.x) || 0));
      const ny = Math.max(0, Math.min(1, Number(c.y) || 0));
      const cx = box.x + nx * box.width;
      const cy = box.y + ny * box.height;
      try {
        if (device === 'mobile') await page.touchscreen.tap(cx, cy);
        else await page.mouse.click(cx, cy);
      } catch (e) { /* click may fail mid-navigation */ }
      await sleep(350);
      if (await isCleared()) return { attempted, cleared: true };
    }

    const submit = await page.$('.AdvancedCaptcha_submit, .CaptchaButton_view_action').catch(() => null);
    if (submit) { await submit.click().catch(() => {}); await submit.dispose().catch(() => {}); }
    await sleep(2000);
    if (await isCleared()) return { attempted, cleared: true };
    return { attempted, reason: 'submitted-not-cleared' };
  } catch (error) {
    log(`Yandex silhouette: stopped (${error.name}: ${error.message})`);
    return { attempted, reason: 'silhouette-error' };
  }
}

module.exports = { loadVisionConfig, ensureVisionService, validateDecision, askVision, askTileVision, solveYandexText, classifyChallengeTiles, isChallengeFrame, probeChallenge, readChallenge, stableChallenge, readCell, findVerifyControl, clickChallengeCell, pickInlineChallengeFrame, solveYandexImages, solveYandexSilhouette };
