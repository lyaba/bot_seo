export function isAvitoUrl(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    ['avito.ru', 'www.avito.ru', 'm.avito.ru'].includes(url.hostname);
}

export function parseSellerKey(input) {
  const url = URL.parse(input);
  if (!url || !isAvitoUrl(url)) return null;
  return url.pathname.match(/^\/brands\/([\w-]+)(?:\/(?:all|profile))?\/?$/i)?.[1].toLowerCase() ?? null;
}

export function parseListingId(input) {
  const value = input.trim();
  if (/^[1-9]\d*$/.test(value)) return value;

  try {
    const url = new URL(value);
    if (isAvitoUrl(url)) {
      return url.pathname.match(/(?:_|\/)([1-9]\d*)\/?$/)?.[1] ?? null;
    }
  } catch {
    // A pasted value that is neither a number nor a URL has no listing ID.
  }
  return null;
}

// Chrome serializes this function before running it in the active tab.
export function scanResults(targetId, expectedOrigin, includeTargetUrl = false, sellerKey = null, knownIds = []) {
  if (location.origin !== expectedOrigin || location.protocol !== 'https:' ||
      !['avito.ru', 'www.avito.ru', 'm.avito.ru'].includes(location.hostname) ||
      /(?:_|\/)[1-9]\d*\/?$/.test(location.pathname)) {
    return { status: 'wrong-page' };
  }

  const catalogSelector = '[data-marker="catalog-serp"]';
  const cardSelector = '[data-marker="item"]';
  const cards = new Map();
  const knownListings = new Set(knownIds);
  let unreadable = false;

  for (const card of document.querySelectorAll(`${catalogSelector} ${cardSelector}`)) {
    if (card.parentElement.closest(cardSelector) ||
        !card.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;

    const attribute = card.getAttribute('data-item-id');
    const link = card.querySelector('a[data-marker="item-title"][href]');
    const url = link ? URL.parse(link.href) : null;
    let linkId;
    if (url?.protocol === 'https:' && !url.port && !url.username && !url.password &&
        ['avito.ru', 'www.avito.ru', 'm.avito.ru'].includes(url.hostname)) {
      linkId = url.pathname.match(/(?:_|\/)([1-9]\d*)\/?$/)?.[1];
    }

    const attributeId = /^[1-9]\d*$/.test(attribute ?? '') ? attribute : undefined;
    if ((!attributeId && !linkId) || (attributeId && linkId && attributeId !== linkId)) {
      unreadable = true;
      continue;
    }
    const id = attributeId ?? linkId;
    const previous = cards.get(id);
    let seller = null;
    if (sellerKey) {
      const sellerLink = card.querySelector('a[data-marker="seller-info/name"][href], [data-marker="seller-info/name"] a[href]');
      const sellerUrl = sellerLink ? URL.parse(sellerLink.href) : null;
      if (sellerUrl?.protocol === 'https:' && !sellerUrl.port && !sellerUrl.username && !sellerUrl.password &&
          ['avito.ru', 'www.avito.ru', 'm.avito.ru'].includes(sellerUrl.hostname)) {
        seller = sellerUrl.pathname.match(/^\/brands\/([\w-]+)(?:\/(?:all|profile))?\/?$/i)?.[1].toLowerCase() ?? null;
      }
    }
    cards.set(id, { url: previous?.url ?? (linkId ? url.href : null), seller: previous?.seller ?? seller });
  }

  if (unreadable || !cards.size) return { status: 'unavailable' };
  if (sellerKey) {
    const ranked = [...cards].map(([id, card], index) => ({ id, position: index + 1, ...card }));
    return {
      status: 'checked',
      count: cards.size,
      matches: ranked.filter(card => knownListings.has(card.id) || card.seller === sellerKey),
      unverified: ranked.filter(card => !card.seller && !knownListings.has(card.id)).length,
    };
  }
  const result = { status: 'checked', position: [...cards.keys()].indexOf(targetId) + 1, count: cards.size };
  if (includeTargetUrl) result.targetUrl = cards.get(targetId)?.url ?? null;
  return result;
}
