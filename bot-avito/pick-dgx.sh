#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$project_dir"

if [[ "${1:-}" == --run ]]; then
  selected="$2"
  shift 2
  status=0
  bash start-dgx.sh --config "$selected" --mobile "$@" || status=$?
  if [[ -t 0 ]]; then
    printf '\n'
    read -r -p 'Нажмите Enter, чтобы закрыть окно.' || true
  fi
  exit "$status"
fi

projects=(projects/*.json)
if ((${#projects[@]} == 0)); then
  zenity --info --title='Авито Бот' --text='В папке projects пока нет проектов.'
  exit 1
fi

rows=()
for index in "${!projects[@]}"; do
  file="${projects[index]}"
  name="$(python3 -c 'import json, sys; name = json.load(open(sys.argv[1], encoding="utf-8")).get("name"); print(" ".join(name.split()) if isinstance(name, str) else "")' "$file" 2>/dev/null)" || name=''
  rows+=("$index" "${name:-${file##*/}}")
done

choice="$(zenity --list --title='Авито Бот — выбор проекта' --width=520 --height=300 \
  --column='Номер' --column='Проект' --hide-column=1 --print-column=1 "${rows[@]}")" || exit 0
[[ "$choice" =~ ^[0-9]+$ ]] || exit 0
selected="${projects[choice]:-}"
[[ -n "$selected" ]] || exit 0

exec gnome-terminal --working-directory="$project_dir" -- \
  bash "$project_dir/pick-dgx.sh" --run "$selected" "$@"
