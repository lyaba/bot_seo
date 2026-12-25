// Local Ollama vision integration; only cropped challenge images leave the browser.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

function loadVisionConfig() {
  const file = path.join(__dirname, 'config', 'google-vision.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return {
    enabled: process.env.GOOGLE_VISION_ENABLED === undefined ? saved.enabled === true : /^(1|true)$/i.test(process.env.GOOGLE_VISION_ENABLED),
    url: process.env.GOOGLE_VISION_URL || saved.url || 'http://127.0.0.1:11435',
    model: process.env.GOOGLE_VISION_MODEL || saved.model || 'qwen3-vl:8b-instruct',
    provider: saved.provider || 'ollama',
    sshHost: saved.sshHost || '',
    tileCheck: saved.tileCheck !== false,
    timeoutMs: 60000, maxRounds: 12, budgetMs: 180000,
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
    'Cells with a blue selection/checkmark are already selected: do not click them again. ' +
    'Return ONLY JSON {"tiles":[cell_numbers_to_click],"verify":false,"unsure":false}. ' +
    'If all matching cells are already selected, or there are no matching objects, return empty tiles and verify true. ' +
    'For dynamically replaced tiles, select matching objects currently visible, then inspect again. ' +
    'If the task is ambiguous or you cannot recognize the objects, set unsure true and do not guess.';
  const image64 = image.toString('base64');
  const schema = { oneOf: [
    { type: 'object', properties: { tiles: { type: 'array', minItems: 1, maxItems: count,
      items: { type: 'integer', enum: Array.from({ length: count }, (_, index) => index + 1) } },
      verify: { const: false }, unsure: { const: false } }, required: ['tiles', 'verify', 'unsure'], additionalProperties: false },
    { type: 'object', properties: { tiles: { type: 'array', maxItems: 0, items: { type: 'integer' } },
      verify: { type: 'boolean' }, unsure: { type: 'boolean' } }, required: ['tiles', 'verify', 'unsure'], additionalProperties: false },
  ] };
  return validateDecision(await visionJson(config, [image64], prompt, schema, timeoutMs), count);
}

async function visionJson(config, images, prompt, schema, timeoutMs) {
  const body = config.provider === 'openai' ? {
    model: config.model, stream: false, temperature: 0, max_tokens: 384, response_format: { type: 'json_object', schema },
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...images.map(image => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }))] }],
  } : { model: config.model, stream: false, format: schema, keep_alive: '5m',
    options: { temperature: 0, num_ctx: 4096, num_predict: 384 },
    messages: [{ role: 'user', images, content: prompt }] };
  const response = await fetch(new URL(config.provider === 'openai' ? '/v1/chat/completions' : '/api/chat', config.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(body),
  });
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

async function classifyChallengeTiles(config, frame, snapshot, cache, { deadline, log, requestTile = askTileVision, isExpired = async () => false }) {
  const cells = await frame.$$('.rc-imageselect-tile');
  const tiles = [];
  let uncertain = false;
  try {
    for (let index = 0; index < snapshot.count; index++) {
      if (await isExpired()) return { tiles: [], verify: false, unsure: true, expired: true };
      if (snapshot.selectedCells.includes(index + 1)) continue;
      if (Date.now() >= deadline) return { tiles: [], verify: false, unsure: true };
      const image = await cells[index].screenshot({ type: 'png' });
      const key = snapshot.instruction + ':' + crypto.createHash('sha256').update(image).digest('hex');
      let answer = cache.get(key);
      if (!answer) {
        answer = await requestTile(config, snapshot.image, image, snapshot.instruction, index + 1, snapshot.count,
          Math.max(1, Math.min(config.timeoutMs, deadline - Date.now())));
        if (answer.certain) cache.set(key, answer);
      }
      log(`Google vision: cell ${index + 1}: ${answer.certain ? (answer.match ? 'object found' : 'object absent') : 'uncertain'}.`);
      if (!answer.certain) uncertain = true;
      else if (answer.match) tiles.push(index + 1);
    }
    return { tiles, verify: !tiles.length && !uncertain, unsure: !tiles.length && uncertain };
  } finally { await Promise.all(cells.map(cell => cell.dispose().catch(() => {}))); }
}

function isChallengeFrame(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^(?:www\.)?(?:google\.com|recaptcha\.net)$/.test(url.hostname) &&
      /^\/recaptcha\/(?:api2|enterprise)\/bframe$/.test(url.pathname);
  } catch { return false; }
}

async function readChallenge(frame, screenshot = false) {
  const info = await frame.evaluate(() => {
    const instruction = document.querySelector('.rc-imageselect-desc-wrapper, .rc-imageselect-instructions')?.innerText?.trim();
    const cells = [...document.querySelectorAll('.rc-imageselect-tile')];
    if (!instruction || ![9, 16].includes(cells.length)) return null;
    if (cells.some(cell => cell.classList.contains('rc-imageselect-dynamic-selected') ||
      [...cell.querySelectorAll('img')].some(img => !img.complete || !img.naturalWidth))) return null;
    const signature = JSON.stringify({ instruction, cells: cells.map(cell => ({
      images: [...cell.querySelectorAll('img')].map(img => img.currentSrc || img.src),
      selected: cell.classList.contains('rc-imageselect-tileselected'),
      loading: cell.classList.contains('rc-imageselect-dynamic-selected'),
    })) });
    return { instruction, count: cells.length, signature,
      selectedCells: cells.flatMap((cell, index) => cell.classList.contains('rc-imageselect-tileselected') ? [index + 1] : []) };
  });
  if (!info || !screenshot) return info;
  const table = await frame.$('.rc-imageselect-table-33, .rc-imageselect-table-44');
  if (!table) return null;
  try {
    const image = await table.screenshot({ type: 'png' });
    return { ...info, image, hash: crypto.createHash('sha256').update(image).digest('hex') };
  } finally { await table.dispose(); }
}

async function stableChallenge(frame, sleep, { timeoutMs = 8000, stableMs = 600 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let previous, unchangedSince = 0;
  do {
    const current = await readChallenge(frame, true);
    if (current && previous?.hash === current.hash && previous.signature === current.signature) {
      if (Date.now() - unchangedSince >= stableMs) return current;
    } else { unchangedSince = Date.now(); }
    previous = current;
    if (Date.now() >= deadline) break;
    await sleep(200);
  } while (Date.now() < deadline);
  return null;
}

async function readCell(control) {
  return control.evaluate(el => ({ selected: el.classList.contains('rc-imageselect-tileselected'),
    pending: el.classList.contains('rc-imageselect-dynamic-selected'),
    images: [...el.querySelectorAll('img')].map(img => img.currentSrc || img.src).join('\n') }));
}

async function clickChallengeCell(page, frame, index, device, sleep) {
  // Reacquire each cell after replacements; never reuse a handle from an old grid.
  const controls = await frame.$$('.rc-imageselect-tile');
  const control = controls[index];
  try {
    if (!control) return { ok: false, reason: 'cell-missing' };
    const before = await readCell(control);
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
        const now = await readCell(control);
        if (now.selected || now.pending || now.images !== before.images) return true;
        await sleep(150);
      } while (Date.now() < end);
      return false;
    };
    if (await confirm()) return { ok: true, reason: 'native-confirmed' };
    // Native iframe coordinates can be wrong on scaled mobile layouts. Only
    // fall back if the same image remains unselected after the observation.
    const current = await readCell(control);
    if (current.images !== before.images || current.pending || current.selected) return { ok: true, reason: 'native-confirmed' };
    await control.evaluate(el => el.click());
    return await confirm() ? { ok: true, reason: 'dom-confirmed' } : { ok: false, reason: 'cell-click-unconfirmed' };
  } finally { await Promise.all(controls.map(control => control.dispose().catch(() => {}))); }
}

async function solveGoogleImages(page, device, { isCleared, isExpired = async () => false, sleep, log = console.log, config, request = askVision } = {}) {
  let attempted = false;
  try {
    config ??= loadVisionConfig();
    if (!config.enabled) return { attempted: false, reason: 'disabled' };
    const deadline = Date.now() + config.budgetMs;
    await ensureVisionService(config);
    let round = 1, analyses = 0;
    const tileCache = new Map();
    while (round <= config.maxRounds && analyses < config.maxRounds * 3 && Date.now() < deadline) {
      if (page.isClosed()) return { attempted, reason: 'page-closed' };
      if (await isCleared()) return { attempted, cleared: true };
      if (await isExpired()) return { attempted, reason: 'captcha-expired' };
      let frame;
      for (const candidate of page.frames().filter(f => isChallengeFrame(f.url()))) {
        const owner = await candidate.frameElement();
        try { if (await owner.isVisible()) { frame = candidate; break; } }
        finally { await owner.dispose(); }
      }
      if (!frame) { await sleep(500); continue; }
      const snapshot = await stableChallenge(frame, sleep, { timeoutMs: Math.min(8000, Math.max(1, deadline - Date.now())) });
      if (!snapshot) { await sleep(500); continue; }
      attempted = true;
      analyses++;
      log(`Google vision: analyzing stable ${snapshot.count}-cell grid on DGX (action ${round}/${config.maxRounds}, snapshot ${analyses}).`);
      const instruction = `${snapshot.instruction}\nCurrently selected cells (widget state): [${snapshot.selectedCells.join(',')}]. ` +
        'Do not return these cells again. If all matching objects are in these selected cells, return empty tiles and verify true.';
      const decision = config.tileCheck !== false
        ? await classifyChallengeTiles(config, frame, snapshot, tileCache, { deadline, log, isExpired })
        : await request(config, snapshot.image, instruction, snapshot.count,
          Math.max(1, Math.min(config.timeoutMs, deadline - Date.now())));
      if (await isCleared()) return { attempted, cleared: true };
      if (await isExpired()) return { attempted, reason: 'captcha-expired' };
      const current = await readChallenge(frame, true);
      if (!current || current.signature !== snapshot.signature || current.hash !== snapshot.hash) {
        log('Google vision: challenge changed while analyzing; taking a new snapshot.');
        continue;
      }
      if (decision.unsure) return { attempted, reason: 'model-uncertain' };
      if (decision.tiles.length && decision.tiles.every(number => snapshot.selectedCells.includes(number))) {
        decision.tiles = [];
        decision.verify = true;
      }
      log(decision.verify ? 'Google vision: verifying selected cells.' : `Google vision: selecting cells ${decision.tiles.join(',')}.`);
      if (!decision.verify) {
        if (!decision.tiles.length) return { attempted, reason: 'no-action' };
        for (const number of decision.tiles) {
          if (await isExpired()) return { attempted, reason: 'captcha-expired' };
          const result = await clickChallengeCell(page, frame, number - 1, device, sleep);
          log(`Google vision: cell ${number}: ${result.reason}.`);
          if (!result.ok) return { attempted, reason: result.reason };
        }
        round++;
        await sleep(500);
        continue;
      }
      const selector = '#recaptcha-verify-button';
      const controls = await frame.$$(selector);
      try {
        await page.bringToFront();
        const control = controls[0];
        if (!control) return { attempted, reason: 'verify-button-missing' };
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
    const detail = /^(Invalid vision response shape|Vision response contains invalid cell numbers|Vision response cannot click cells and verify simultaneously|Vision API HTTP \d+|Configured vision model is not installed|Vision service health check failed)$/.test(error.message || '')
      ? error.message : (error.name || 'Error');
    log(`Google vision: stopped (${detail}); falling back to manual verification.`);
    return { attempted, reason: 'vision-error' };
  }
}

module.exports = { loadVisionConfig, ensureVisionService, validateDecision, askVision, askTileVision, classifyChallengeTiles, isChallengeFrame, readChallenge, stableChallenge, clickChallengeCell, solveGoogleImages };
