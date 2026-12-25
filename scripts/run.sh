#!/bin/bash
# Запуск одного прогону: правильний PATH + лог по днях у data/logs/.
# Хто запустив — env RUN_TRIGGER (його читає run.ts): launchd запускає без аргументів і без змінної → «launchd»;
# schedule.sh run-now / sync ставлять RUN_TRIGGER=manual (плагін). Не аргументом: parseArgs у run.ts строгий.
set -u
cd "$(dirname "$0")/.." || exit 1
# ~/.local/bin — першим: там актуальний claude, який оновлюється сам; у /usr/local/bin лежить старий (npm)
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p data/logs
LOG="data/logs/$(date +%Y-%m-%d).log"
if [ -z "${RUN_TRIGGER:-}" ] && [ $# -eq 0 ]; then RUN_TRIGGER="launchd"; fi
export RUN_TRIGGER="${RUN_TRIGGER:-}"
case "$RUN_TRIGGER" in
  launchd) HOW="launchd" ;;
  manual) HOW="вручну (плагін)" ;;
  *) HOW="вручну" ;;
esac
[ $# -gt 0 ] && HOW="$HOW: $*"
echo "===== $(date '+%Y-%m-%d %H:%M:%S') запуск $HOW =====" >> "$LOG"

# Після пробудження Mac мережа піднімається не одразу (прогін 2026-12-07 13:22 впав з «fetch failed»).
# Чекаємо маршрут за замовчуванням до ~60 с; жодних запитів до сайтів — лише локальна таблиця маршрутів.
for i in $(seq 1 12); do
  route -n get default >/dev/null 2>&1 && break
  [ "$i" -eq 1 ] && echo "$(date '+%H:%M:%S') мережа недоступна — чекаю до 60 с" >> "$LOG"
  sleep 5
done

node --disable-warning=ExperimentalWarning --import tsx src/run.ts "$@" >> "$LOG" 2>&1
code=$?
echo "===== завершено, код $code =====" >> "$LOG"
# Логи старші за 30 днів — видаляємо
find data/logs -name '*.log' -mtime +30 -delete 2>/dev/null
exit $code
