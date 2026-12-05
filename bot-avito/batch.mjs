import { isAvitoUrl, parseListingId, parseSellerKey, scanResults } from './avito.mjs';

function readAvitoUrl(value, field) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !isAvitoUrl(url)) throw new Error(`Укажите полный HTTPS-адрес Авито в поле ${field}.`);
  return url;
}

export function prepareProject(project) {
  const listingId = project?.listingUrl === undefined ? null
    : parseListingId(readAvitoUrl(project.listingUrl, 'listingUrl').href);
  if (project?.listingUrl !== undefined && !listingId) throw new Error('В ссылке listingUrl должен быть номер объявления.');
  const sellerUrl = project?.sellerUrl === undefined ? null : readAvitoUrl(project.sellerUrl, 'sellerUrl');
  const sellerKey = sellerUrl ? parseSellerKey(sellerUrl.href) : null;
  if (sellerUrl && !sellerKey) throw new Error('Укажите ссылку на магазин Авито вида /brands/… в поле sellerUrl.');
  if (!listingId && !sellerKey) throw new Error('Укажите ссылку на объявление или профиль продавца.');
  const listingUrls = project.listingUrls ?? [];
  if (!Array.isArray(listingUrls)) throw new Error('Поле listingUrls должно быть массивом ссылок.');
  const knownIds = listingUrls.map(link => {
    const id = parseListingId(readAvitoUrl(link, 'listingUrls').href);
    if (!id) throw new Error('Каждая ссылка в listingUrls должна вести на отдельное объявление.');
    return id;
  });
  if (sellerKey && listingId) knownIds.push(listingId);

  const searchUrl = readAvitoUrl(project.searchUrl, 'searchUrl');
  if (parseListingId(searchUrl.href)) throw new Error('В поле searchUrl нужна ссылка на выдачу Авито.');
  if (!Array.isArray(project.queries) || !project.queries.length ||
      project.queries.some(query => typeof query !== 'string' || !query.trim())) {
    throw new Error('Добавьте в массив queries хотя бы один непустой поисковый запрос.');
  }

  searchUrl.hash = '';
  searchUrl.searchParams.delete('p');
  const queries = [...new Set(project.queries.map(query => query.trim()))].map(query => {
    const url = new URL(searchUrl);
    url.searchParams.set('q', query);
    return { query, url };
  });
  return { listingId, sellerKey, knownIds, queries };
}

function checkPage(response, url, requestedSearch) {
  if (!url || !isAvitoUrl(url)) throw new Error('Авито перенаправил браузер за пределы площадки.');
  const status = response?.status();
  if (status === 429 || status === 439) {
    const lines = [`Авито отклонил запрос (HTTP ${status}). Проверка остановлена.`];
    const retryAfter = response.headers()['retry-after']?.trim();
    if (/^\d+$/.test(retryAfter ?? '')) {
      lines.push(`Авито просит подождать ${retryAfter} сек. перед новой проверкой.`);
    }
    const source = URL.parse(requestedSearch);
    if (source && isAvitoUrl(source)) {
      const manual = new URL(source.pathname, source.origin);
      for (const field of ['q', 'f', 's']) {
        for (const value of source.searchParams.getAll(field)) manual.searchParams.append(field, value);
      }
      lines.push(`Ручная проверка в обычном Chrome: ${manual.href}`);
      lines.push('Если страница открывается, нажмите «Проверить позицию» в расширении «Авито Авто».');
    }
    throw new Error(lines.join('\n'));
  }
  if ([401, 403].includes(status)) throw new Error(`Авито ограничил доступ (HTTP ${status}).`);
  if (!response?.ok()) throw new Error(`Страница не открылась${status ? ` (HTTP ${status})` : ''}.`);
}

async function openPage(page, url, referer) {
  let response;
  try {
    response = await page.goto(url, { referer, waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('Авито не загрузился за 30 секунд.');
    throw new Error('Браузер не смог открыть страницу Авито.');
  }
  const landing = URL.parse(page.url());
  checkPage(response, landing, referer ?? url);
  return landing;
}

export async function runBatch(page, { listingId, sellerKey, knownIds, queries }, { open = true, log = console.log } = {}) {
  for (const { query, url } of queries) {
    log(`Запрос «${query}»`);
    const landing = await openPage(page, url.href);

    // A redirect that drops the query must not be reported as this query's results.
    if (landing.searchParams.get('q')?.trim().toLowerCase() !== query.toLowerCase()) {
      throw new Error('После загрузки Авито изменил поисковый запрос.');
    }
    if ((landing.searchParams.get('p') ?? '1') !== '1') {
      throw new Error('Авито открыл другую страницу выдачи.');
    }

    try {
      await page.waitForSelector('[data-marker="catalog-serp"] [data-marker="item"]', { timeout: 10_000 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      throw new Error('Авито не показал читаемую выдачу.');
    }

    const scan = await page.evaluate(scanResults, listingId, landing.origin, true, sellerKey ?? null, knownIds);
    if (scan.status !== 'checked') throw new Error('Не удалось подтвердить содержимое выдачи Авито.');
    const matches = sellerKey ? scan.matches
      : scan.position ? [{ id: listingId, position: scan.position, url: scan.targetUrl }] : [];
    if (!matches.length) {
      log(sellerKey
        ? `  Нет подтверждённых совпадений среди ${scan.count} карточек на первой странице.`
        : `  Объявление не найдено среди ${scan.count} карточек на первой странице.`);
    }
    if (scan.unverified) log(`  Для ${scan.unverified} из ${scan.count} карточек продавец не подтверждён.`);
    for (const match of matches) {
      log(`  Объявление № ${match.id}, позиция на первой странице — ${match.position} из ${scan.count}.`);
      if (!open) continue;
      if (!match.url || parseListingId(match.url) !== match.id) {
        log('  В найденной карточке нет подтверждённой ссылки для перехода.');
        continue;
      }
      const detail = await openPage(page, match.url, landing.href);
      if (parseListingId(detail.href) !== match.id) {
        throw new Error('После перехода Авито открыл другую страницу.');
      }
      log(`  Открыто объявление № ${match.id}.`);
    }
  }
}
