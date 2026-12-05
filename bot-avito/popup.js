import { isAvitoUrl, parseListingId, parseSellerKey, scanResults } from './avito.mjs';

const form = document.querySelector('form');
const input = document.querySelector('#listing');
const result = document.querySelector('#result');
const button = form.querySelector('button');

chrome.storage.local.get(['listingId', 'sellerKey']).then(({ listingId, sellerKey }) => {
  if (input.value === '') input.value = sellerKey ? `https://www.avito.ru/brands/${sellerKey}` : listingId ?? '';
}).catch(() => {});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const listingId = parseListingId(input.value);
  const sellerKey = parseSellerKey(input.value.trim());
  if (!listingId && !sellerKey) {
    result.textContent = 'Вставьте полную HTTPS-ссылку Авито на магазин или объявление либо введите номер объявления.';
    return;
  }

  button.disabled = true;
  result.textContent = 'Проверяю открытую страницу…';
  try {
    if (sellerKey) {
      await chrome.storage.local.set({ sellerKey });
      await chrome.storage.local.remove('listingId');
    } else {
      await chrome.storage.local.set({ listingId });
      await chrome.storage.local.remove('sellerKey');
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url ? new URL(tab.url) : null;
    if (!url || !isAvitoUrl(url)) {
      result.textContent = 'Откройте вкладку с выдачей Авито и повторите проверку.';
      return;
    }

    const [execution] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: scanResults,
      args: [listingId, url.origin, false, sellerKey],
    });
    const scan = execution.result;
    if (scan.status === 'checked' && sellerKey) {
      const lines = scan.matches.map(({ id, position }) => `№ ${id} — место ${position} из ${scan.count}.`);
      if (!lines.length) lines.push(`Нет подтверждённых совпадений среди ${scan.count} карточек.`);
      if (scan.unverified) lines.push(`У ${scan.unverified} карточек продавец не подтверждён.`);
      result.textContent = lines.join('\n');
    } else if (scan.status === 'checked') {
      result.textContent = scan.position
        ? `Место на этой странице — ${scan.position} из ${scan.count}.`
        : `Объявление не найдено среди ${scan.count} карточек на этой странице.`;
    } else if (scan.status === 'wrong-page') {
      result.textContent = 'Перейдите на страницу поиска Авито и повторите проверку.';
    } else {
      result.textContent = 'Не удалось прочитать выдачу. Дождитесь загрузки карточек и проверьте снова.';
    }
  } catch {
    result.textContent = 'Не удалось проверить вкладку. Откройте выдачу Авито и повторите проверку.';
  } finally {
    button.disabled = false;
  }
});
