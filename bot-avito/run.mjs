import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { prepareProject, runBatch } from './batch.mjs';

let browser;
try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'check-config': { type: 'boolean' },
      'check-only': { type: 'boolean' },
      mobile: { type: 'boolean' },
    },
  });

  const path = values.config ?? new URL('./project.local.json', import.meta.url);
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Скопируйте project.example.json в project.local.json и заполните настройки.');
    if (error instanceof SyntaxError) throw new Error('Проверьте синтаксис JSON конфигурации.');
    throw error;
  }

  const project = prepareProject(config);
  const target = project.sellerKey ? `Профиль продавца ${project.sellerKey}` : `Объявление № ${project.listingId}`;
  console.log(`${target}. Запросов: ${project.queries.length}.`);
  if (!values['check-config']) {
    const { default: puppeteer } = await import('puppeteer-core');
    const executablePath = process.env.AVITO_CHROME_PATH;
    const args = process.env.AVITO_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
    const defaultViewport = values.mobile
      ? { width: 390, height: 844, isMobile: true, hasTouch: true }
      : undefined;
    browser = await puppeteer.launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless: false,
      args,
      defaultViewport,
    });
    const [page] = await browser.pages();
    await runBatch(page ?? await browser.newPage(), project, { open: !values['check-only'] });
  }
} catch (error) {
  console.error(`Авито: ${error.message}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
