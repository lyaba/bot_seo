# Запуск на DGX

Проект: `/home/marat_admin/Desktop/bot_seo`.

## Yandex-бот
На рабочем столе дважды нажмите **Bot SEO**, выберите проект в списке и нажмите **Запустить**.
Откроется терминал с выводом работы. Остановка — Ctrl+C. Закрытие окна может
остановить запущенный вручную бот. Автоматический фоновый запуск не включён.

Из терминала DGX:

```bash
~/Desktop/bot_seo/launch-bot.sh
```

## Google-бот (капча решается автоматически через DGX vision)
На рабочем столе дважды нажмите **Google Bot**, выберите проект мышью и нажмите «Запустить» —
запуск сразу идёт в автоматическом режиме: чекбокс reCAPTCHA нажимается сам, картинки
солвинтся моделью `qwen3-vl:8b-instruct` на этом сервере (`bot-seo-vision.service`,
API `http://127.0.0.1:11435`).

Из терминала DGX:

```bash
~/Desktop/bot_seo/launch-google.sh
```

Автоматический режим включён по умолчанию (`GOOGLE_VISION_ENABLED=1`, без
`GOOGLE_CAPTCHA_MANUAL_ONLY`). Ручной тест капчи — см. `bot-haibo/GOOGLE.md`.

## Прочее

Если запускаете оригинальные .sh-скрипты, сначала подключите окружение:

```bash
cd ~/Desktop/bot_seo
source ./server-env.sh
cd bot-haibo
./haibomotor.sh
```

Если запускаете скрипты по SSH без рабочего стола:

```bash
export HAIBO_HEADLESS=1
```

Основные файлы:

- `bot-haibo/projects.json` — список проектов и запросов.
- `bot-haibo/.env`, `bot-haibo/config/captcha.json`, `bot-haibo/config/google-vision.json` — приватные настройки, права 600.
- `.dgx-runtime/runtime.json` — пути Linux ARM64 Node/Chromium/Python.
- `.dgx-runtime/setup_status.json` — результат установки.
- `.dgx-runtime/setup.log` — журнал установки.
- `bot-haibo/dgx-vision/` — файлы vision-сервиса (модель, systemd-юнит, запуск).

`.profiles` с Mac не переносилась. При первом настоящем запуске бот создаст новые
профили на сервере. `node_modules` и виртуальные окружения установлены заново для
Ubuntu ARM64. Системные Node/Python и другие проекты DGX не изменялись.

Заметка по восстановлению: при синхронизации кода с Mac не затирайте `--delete`
каталоги `.dgx-runtime/` (Node ARM64, Chromium, `runtime.json`) и лаунчеры
`launch-bot.sh` / `launch-google.sh` — они есть только на DGX. Если это произошло:
скачайте tarball Node v22.23.4, распакуйте в `.dgx-runtime/node-v22.23.4-linux-arm64`,
сделайте symlink `node`, заново установите браузеры
(`PLAYWRIGHT_BROWSERS_PATH=<repo>/.dgx-runtime/browsers node .dgx-runtime/browser-tools/node_modules/playwright/cli.js install chromium`)
и пересоздайте `runtime.json` по образцу из `setup.log`.
