#!/usr/bin/env bash
# Автоматический запуск Google-бота (капча решается через DGX vision-сервис).
set -u
ROOT="$(cd -- "$(dirname -- "$0")" && pwd)"
BOT="$ROOT/bot-haibo"
RUNTIME="$ROOT/.dgx-runtime"
pause_exit() { printf "\nНажмите Enter, чтобы закрыть окно."; read -r _; exit "${1:-0}"; }
if [[ ! -f "$RUNTIME/runtime.json" ]]; then
  printf "Установка ещё не завершена. Статус: %s/setup_status.json\n" "$RUNTIME"
  pause_exit 1
fi
export PATH="$RUNTIME/node/bin:$PATH"
export PUPPETEER_EXECUTABLE_PATH="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[\"browser\"])" "$RUNTIME/runtime.json")"
export GOOGLE_VISION_ENABLED=1
unset GOOGLE_CAPTCHA_MANUAL_ONLY
cd -- "$BOT" || exit 1
mapfile -t projects < <(python3 -c "import json; print(\"\n\".join(json.load(open(\"projects.json\"))))")
case "${1:-}" in
  --project)
    project="${2:-}"
    if [[ -z "$project" ]] || ! printf '%s\n' "${projects[@]}" | grep -Fxq -- "$project"; then
      printf '%s\n' 'Проект отсутствует в списке.' >&2
      exit 1
    fi
    ;;
  '')
    printf "GOOGLE SEO — выбор проекта (автоматический режим, капча через DGX)\n\n"
    for i in "${!projects[@]}"; do printf "%2d. %s\n" "$((i+1))" "${projects[$i]}"; done
    printf "\n 0. Выход\n\n"
    if ! read -r -p "Номер проекта: " choice || [[ "$choice" == 0 ]]; then
      exit 0
    fi
    if [[ ! "$choice" =~ ^[0-9]{1,2}$ ]] || ((10#$choice < 1 || 10#$choice > ${#projects[@]})); then
      printf "Неверный номер.\n"; pause_exit 1
    fi
    project="${projects[$((10#$choice-1))]}"
    ;;
  *)
    printf '%s\n' 'Укажите --project <проект> или откройте ярлык с рабочего стола.' >&2
    exit 2
    ;;
esac
printf "\nЗапуск: %s\nОстановить: Ctrl+C\n\n" "$project"
flock -n "$RUNTIME/bot-google.lock" node google_search_visit.js --project "$project"
result=$?
if [[ "$result" -ne 0 ]]; then printf "\nЗапуск завершился с кодом %s. Другой экземпляр может уже работать.\n" "$result"; fi
pause_exit "$result"
