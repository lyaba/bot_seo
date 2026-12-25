#!/usr/bin/env bash
set -u
ROOT="$(cd -- "$(dirname -- "$0")" && pwd)"
BOT="$ROOT/bot-haibo"
RUNTIME="$ROOT/.dgx-runtime"

pause_exit() {
  if [[ -t 0 ]]; then
    printf '\nНажмите Enter, чтобы закрыть окно.'
    read -r _
  fi
  exit "${1:-0}"
}

fail() {
  local message="$1"
  if [[ "$mode" == --gui ]]; then
    zenity --error --title='Bot SEO' --text="$message" || true
    exit 1
  fi
  printf '%s\n' "$message" >&2
  pause_exit 1
}

mode="${1:-}"
if [[ ! -f "$RUNTIME/runtime.json" ]]; then
  fail "Установка ещё не завершена. Статус: $RUNTIME/setup_status.json"
fi
if ! project_list="$(python3 -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))))' "$BOT/projects.json")" || [[ -z "$project_list" ]]; then
  fail 'Не удалось загрузить список проектов из projects.json.'
fi
mapfile -t projects <<< "$project_list"

case "$mode" in
  --gui)
    project="$(zenity --list --title='Bot SEO — выбор проекта' \
      --text='Выберите проект и нажмите «Запустить».' --column='Проект' \
      --width=490 --height=450 --ok-label='Запустить' --cancel-label='Закрыть' \
      -- "${projects[@]}")" || exit 0
    [[ -n "$project" ]] || exit 0
    exec gnome-terminal -- "$ROOT/launch-bot.sh" --project "$project"
    ;;
  --project)
    project="${2:-}"
    configured=false
    for name in "${projects[@]}"; do
      if [[ "$name" == "$project" ]]; then
        configured=true
        break
      fi
    done
    if [[ "$configured" == false ]]; then
      fail 'Проект отсутствует в списке.'
    fi
    ;;
  '')
    printf 'BOT SEO — выбор проекта\n\n'
    for i in "${!projects[@]}"; do
      printf '%2d. %s\n' "$((i+1))" "${projects[$i]}"
    done
    printf '\n 0. Выход\n\n'
    if ! read -r -p 'Номер проекта: ' choice || [[ "$choice" == 0 ]]; then
      exit 0
    fi
    if [[ ! "$choice" =~ ^[0-9]{1,6}$ ]] || ((10#$choice < 1 || 10#$choice > ${#projects[@]})); then
      fail 'Неверный номер.'
    fi
    project="${projects[$((10#$choice-1))]}"
    ;;
  *) fail 'Укажите --gui или --project <проект>.' ;;
esac

export PATH="$RUNTIME/node/bin:$PATH"
export PUPPETEER_EXECUTABLE_PATH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["browser"])' "$RUNTIME/runtime.json")"
export HAIBO_PYTHON="$BOT/.venv/bin/python"
if [[ -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  export HAIBO_HEADLESS=1
else
  export HAIBO_CAPTCHA_MANUAL_ONLY=1
fi
cd -- "$BOT" || exit 1
printf '\nЗапуск: %s\nОстановить: Ctrl+C\n\n' "$project"
flock -n "$RUNTIME/bot.lock" node yandex_search_visit.js --project "$project"
result=$?
if [[ "$result" -ne 0 ]]; then
  printf '\nЗапуск завершился с кодом %s. Другой экземпляр может уже работать.\n' "$result"
fi
pause_exit "$result"
