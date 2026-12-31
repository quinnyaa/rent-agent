#!/bin/bash
# Автозапуск через launchd (macOS) і налаштування, які змінює плагін SwiftBar.
#   scripts/schedule.sh interval 60|180|300|1440  — розклад: щогодини / 3 год / 5 год / раз на добу; вмикає, якщо вимкнено.
#                                                   Прогону одразу НЕ робить (лише за розкладом і після входу в систему)
#   scripts/schedule.sh install [хвилин]   — встановити/оновити і ввімкнути (за замовчуванням 60 хв) + прогін одразу
#   scripts/schedule.sh uninstall          — видалити повністю (прибирає plist)
#   scripts/schedule.sh disable            — вимкнути, plist лишається; стан переживає перезавантаження
#   scripts/schedule.sh enable             — ввімкнути назад (без позачергового прогону)
#   scripts/schedule.sh status             — стан: увімкнено / вимкнено / не встановлено, інтервал
#   scripts/schedule.sh run-now            — прогін зараз у фоні; працює і з вимкненим автозапуском
#   scripts/schedule.sh sync               — прогін зі звіркою: нові з пошуку + видалення зниклих із БД (у фоні)
#   scripts/schedule.sh model [text|photo sonnet|opus|haiku] — модель для тексту/фото (data/settings.env); без аргументів — поточні
#   scripts/schedule.sh effort [text|photo low|medium|high|xhigh|max|default] — effort для тексту/фото (там само);
#                                                   default — повернути типове (текст max, фото — на розсуд CLI)
#   scripts/schedule.sh city [poprad|kosice|presov|mikulas] — місто пошуку для всіх прогонів (там само); без аргументів — поточне
#   scripts/schedule.sh budget [місто [сума|default|ask]] — бюджет «до», €/міс., свій для кожного міста (там само);
#                                                   default — як у src/cities.ts, ask — вікно для введення (плагін)
#   scripts/schedule.sh bot install|restart|stop|status|uninstall — постійний процес бота (окремий агент com.rentagent.bot);
#                                                   restart — після зміни коду чи .env; stop діє й після перезавантаження
set -eu
LABEL="com.rentagent.poprad"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DOMAIN="gui/$(id -u)"
SETTINGS="$DIR/data/settings.env"
INTERVALS="60 180 300 1440"

is_disabled() {
  launchctl print-disabled "$DOMAIN" 2>/dev/null | grep -Eq "\"$LABEL\"[[:space:]]*=>[[:space:]]*(disabled|true)"
}

is_loaded() {
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
}

# Плановий прогін іде саме зараз (процес належить launchd-агенту; bootout його вбив би)
job_running() {
  launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -Eq '^[[:space:]]*state = running'
}

interval_name() {
  case "$1" in
    60) echo "щогодини" ;;
    180) echo "кожні 3 год" ;;
    300) echo "кожні 5 год" ;;
    1440) echo "раз на добу" ;;
    *) echo "кожні $1 хв" ;;
  esac
}

# plist на диску — з RunAtLoad: після входу в систему прогін одразу, далі кожні $1 хв
write_plist() {
  local min="$1"
  mkdir -p "$DIR/data/logs" "$HOME/Library/LaunchAgents"
  chmod +x "$DIR/scripts/run.sh"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$DIR/scripts/run.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>StartInterval</key><integer>$((min * 60))</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$DIR/data/logs/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/logs/launchd.err.log</string>
</dict>
</plist>
PLIST
}

unload() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  # bootout завершується не миттєво; bootstrap одразу після нього може впасти з «5: Input/output error»
  for _ in 1 2 3 4 5 6 7 8 9 10; do is_loaded || return 0; sleep 0.5; done
}

# Завантажити агента БЕЗ прогону зараз. launchd запускає при bootstrap лише через RunAtLoad (StartInterval перший раз
# спрацьовує через інтервал — перевірено 2026-12-07 на окремому тестовому агенті). Тому bootstrap іде з тимчасової
# копії plist без RunAtLoad, а на диску лишається plist з RunAtLoad — його launchd бере при вході в систему.
# Копія після bootstrap не потрібна: launchd читає plist лише під час завантаження.
load_quiet() {
  local tmpdir tmp
  # launchctl bootstrap приймає лише файл з розширенням .plist — тому тимчасова папка, а в ній <label>.plist
  tmpdir="$(mktemp -d "$DIR/data/.launchd.XXXXXX")"
  tmp="$tmpdir/$LABEL.plist"
  cp "$PLIST" "$tmp"
  plutil -replace RunAtLoad -bool false "$tmp"
  unload
  local ok=1
  for _ in 1 2 3; do
    if launchctl bootstrap "$DOMAIN" "$tmp" 2>/dev/null; then ok=0; break; fi
    sleep 1
  done
  rm -rf "$tmpdir"
  if [ $ok -eq 0 ]; then
    # Для плагіна: від цього моменту launchd відраховує інтервал до наступного запуску
    date -u +%Y-%m-%dT%H:%M:%S.000Z > "$DIR/data/schedule.loaded"
    return 0
  fi
  # Не лишати розклад вимкненим через збій: завантажуємо звичайний plist (з ним буде позачерговий прогін)
  echo "Тихе завантаження не вдалося — завантажую звичайний plist (буде прогін зараз)" >&2
  launchctl bootstrap "$DOMAIN" "$PLIST"
}

# Записати KEY=value у settings.env; порожнє значення — прибрати ключ.
# Атомарно: тимчасовий файл у тій самій папці + mv — прогін не прочитає напівзаписаний файл
save_setting() {
  local tmp
  mkdir -p "$DIR/data"
  tmp="$(mktemp "$DIR/data/.settings.XXXXXX")"
  { grep -v "^$1=" "$SETTINGS" 2>/dev/null || true; [ -z "$2" ] || echo "$1=$2"; } > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$SETTINGS"
}

# Вікно macOS із полем для суми: $1 — текст, $2 — початкове значення. Друкує введене; «Скасувати» → код 1.
# Значення йдуть аргументами (argv), а не всередині коду AppleScript
ask_budget() {
  osascript - "$1" "$2" 2>/dev/null <<'OSA'
on run argv
  activate
  set r to display dialog (item 1 of argv) default answer (item 2 of argv) with title "rent-agent" buttons {"Скасувати", "Зберегти"} default button 2 cancel button 1
  return text returned of r
end run
OSA
}

# Бот: KeepAlive перезапускає його після падіння; AbandonProcessGroup — запущені з бота прогони переживають його зупинку.
# ProcessType не задано навмисно: Background сповільнив би відповіді
write_bot_plist() {
  mkdir -p "$DIR/data/logs" "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$DIR/scripts/bot.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$DIR/data/logs/bot.err.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/logs/bot.err.log</string>
</dict>
</plist>
PLIST
}

start_bot() {
  write_bot_plist
  unload
  launchctl enable "$DOMAIN/$LABEL"
  for _ in 1 2 3; do
    launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && return 0
    sleep 1
  done
  launchctl bootstrap "$DOMAIN" "$PLIST"
}

plist_interval_min() {
  local sec
  sec="$(plutil -extract StartInterval raw "$PLIST" 2>/dev/null || true)"
  [ -n "$sec" ] && echo $((sec / 60))
}

case "${1:-}" in
  interval)
    MIN="${2:-}"
    case " $INTERVALS " in
      *" $MIN "*) ;;
      *) echo "Інтервал має бути одним із: $INTERVALS (хвилин)" >&2; exit 2 ;;
    esac
    if job_running; then
      echo "Зараз іде плановий прогін — змініть розклад після його завершення" >&2; exit 1
    fi
    mkdir -p "$DIR/data"
    write_plist "$MIN"
    launchctl enable "$DOMAIN/$LABEL"
    load_quiet
    echo "Розклад: $(interval_name "$MIN") (і після входу в систему). Прогону зараз не було — для нього: run-now"
    ;;
  install)
    MIN="${2:-60}"
    write_plist "$MIN"
    unload
    launchctl enable "$DOMAIN/$LABEL"
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "Встановлено й увімкнено: $(interval_name "$MIN") + одразу після входу в систему. Логи: $DIR/data/logs/"
    ;;
  uninstall)
    unload
    launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Автозапуск видалено"
    ;;
  disable)
    if [ ! -f "$PLIST" ]; then
      echo "Не встановлено: нічого вимикати"; exit 1
    fi
    unload
    launchctl disable "$DOMAIN/$LABEL"
    echo "Автозапуск вимкнено (діє й після перезавантаження). Ручний запуск і звірка працюють. Увімкнути: bash scripts/schedule.sh enable"
    ;;
  enable)
    if [ ! -f "$PLIST" ]; then
      exec bash "$0" interval 60
    fi
    mkdir -p "$DIR/data"
    launchctl enable "$DOMAIN/$LABEL"
    is_loaded || load_quiet
    echo "Автозапуск увімкнено: $(interval_name "$(plist_interval_min)")"
    ;;
  status)
    if [ ! -f "$PLIST" ] && ! is_loaded; then
      echo "Стан: не встановлено"
    elif is_disabled; then
      echo "Стан: вимкнено"
    elif is_loaded; then
      echo "Стан: увімкнено"
      INFO="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null)"
      SEC="$(printf '%s\n' "$INFO" | sed -n 's/.*run interval = \([0-9]*\) seconds.*/\1/p' | head -1)"
      [ -n "$SEC" ] && echo "Інтервал: $((SEC / 60)) хв ($(interval_name $((SEC / 60))))"
      printf '%s\n' "$INFO" | sed -n 's/^[[:space:]]*state = \(.*\)/Процес: \1/p' | head -1
      CODE="$(printf '%s\n' "$INFO" | sed -n 's/^[[:space:]]*last exit code = \(.*\)/\1/p' | head -1)"
      echo "Код виходу останнього запуску: ${CODE:-—}"
      RUNS="$(printf '%s\n' "$INFO" | sed -n 's/^[[:space:]]*runs = \([0-9]*\)/\1/p' | head -1)"
      echo "Запусків (з моменту завантаження агента): ${RUNS:-0}"
    else
      echo "Стан: не завантажено (є plist, але не bootstrapped). Виконайте: bash scripts/schedule.sh enable"
    fi
    ;;
  run-now)
    # Не через launchd (kickstart працює лише з увімкненим агентом). Від одночасного прогону захищає data/run.lock.
    mkdir -p "$DIR/data/logs"
    chmod +x "$DIR/scripts/run.sh"
    RUN_TRIGGER=manual nohup /bin/bash "$DIR/scripts/run.sh" >/dev/null 2>&1 &
    disown 2>/dev/null || true
    echo "Запущено у фоні. Лог: tail -f $DIR/data/logs/$(date +%Y-%m-%d).log"
    ;;
  sync)
    # Не через launchd: працює і при вимкненому автозапуску. Від одночасного прогону захищає data/run.lock.
    mkdir -p "$DIR/data/logs"
    chmod +x "$DIR/scripts/run.sh"
    RUN_TRIGGER=manual nohup /bin/bash "$DIR/scripts/run.sh" --sync >/dev/null 2>&1 &
    disown 2>/dev/null || true
    echo "Звірку запущено у фоні. Лог: tail -f $DIR/data/logs/$(date +%Y-%m-%d).log"
    ;;
  model)
    if [ $# -eq 1 ]; then
      TEXT="$(sed -n 's/^TEXT_MODEL=//p' "$SETTINGS" 2>/dev/null | tail -1)"
      PHOTO="$(sed -n 's/^PHOTO_MODEL=//p' "$SETTINGS" 2>/dev/null | tail -1)"
      echo "Модель тексту: ${TEXT:-sonnet}, модель фото: ${PHOTO:-haiku} ($SETTINGS)"
      exit 0
    fi
    case "${2:-}" in
      text) KEY="TEXT_MODEL" ;;
      photo) KEY="PHOTO_MODEL" ;;
      *) echo "Використання: schedule.sh model text|photo sonnet|opus|haiku" >&2; exit 2 ;;
    esac
    case "${3:-}" in
      sonnet|opus|haiku) ;;
      *) echo "Модель має бути: sonnet | opus | haiku" >&2; exit 2 ;;
    esac
    save_setting "$KEY" "$3"
    echo "Модель $([ "$2" = text ] && echo тексту || echo фото): $3 — діє з наступного прогону"
    ;;
  effort)
    if [ $# -eq 1 ]; then
      TEXT="$(sed -n 's/^TEXT_EFFORT=//p' "$SETTINGS" 2>/dev/null | tail -1)"
      PHOTO="$(sed -n 's/^PHOTO_EFFORT=//p' "$SETTINGS" 2>/dev/null | tail -1)"
      echo "Effort тексту: ${TEXT:-max}, effort фото: ${PHOTO:-типовий CLI} ($SETTINGS)"
      exit 0
    fi
    case "${2:-}" in
      text) KEY="TEXT_EFFORT" ;;
      photo) KEY="PHOTO_EFFORT" ;;
      *) echo "Використання: schedule.sh effort text|photo low|medium|high|xhigh|max|default" >&2; exit 2 ;;
    esac
    case "${3:-}" in
      low|medium|high|xhigh|max) VALUE="$3" ;;
      default) VALUE="" ;;
      *) echo "Effort має бути: low | medium | high | xhigh | max | default" >&2; exit 2 ;;
    esac
    save_setting "$KEY" "$VALUE"
    echo "Effort $([ "$2" = text ] && echo тексту || echo фото): $3 — діє з наступного прогону"
    ;;
  city)
    if [ $# -eq 1 ]; then
      CUR="$(sed -n 's/^CITY=//p' "$SETTINGS" 2>/dev/null | tail -1)"
      echo "Місто: ${CUR:-poprad} ($SETTINGS)"
      exit 0
    fi
    # Ключі — з CITIES у src/cities.ts; у плагіні показуються лише ті, що в його CITY_KEYS
    case "${2:-}" in
      poprad|kosice|presov|mikulas|bratislava) ;;
      *) echo "Місто має бути: poprad | kosice | presov | mikulas | bratislava" >&2; exit 2 ;;
    esac
    save_setting CITY "$2"
    echo "Місто: $2 — діє з наступного прогону"
    ;;
  budget)
    CITY_KEY="${2:-$(sed -n 's/^CITY=//p' "$SETTINGS" 2>/dev/null | tail -1)}"
    CITY_KEY="${CITY_KEY:-poprad}"
    case "$CITY_KEY" in
      poprad) NAME="Poprad" ;;
      kosice) NAME="Košice" ;;
      presov) NAME="Prešov" ;;
      mikulas) NAME="Liptovský Mikuláš" ;;
      bratislava) NAME="Bratislava" ;;
      *) echo "Місто має бути: poprad | kosice | presov | mikulas | bratislava" >&2; exit 2 ;;
    esac
    KEY="BUDGET_$(printf '%s' "$CITY_KEY" | tr 'a-z' 'A-Z')"
    CUR="$(sed -n "s/^$KEY=//p" "$SETTINGS" 2>/dev/null | tail -1)"
    # Типова межа — cenado цього міста в src/cities.ts
    BASE="$(sed -n "/key: '$CITY_KEY'/,/cenado=/s/.*cenado=\([0-9]*\).*/\1/p" "$DIR/src/cities.ts")"
    if [ $# -le 2 ]; then
      if [ -n "$CUR" ]; then echo "Бюджет · $NAME: до $CUR € ($SETTINGS)"
      else echo "Бюджет · $NAME: до $BASE € (типовий, src/cities.ts)"
      fi
      exit 0
    fi
    VALUE="$3"
    PROMPT="$NAME: бюджет до, € на місяць (ціле число від 100 до 10000).
Порожнє поле — типовий ($BASE €)."
    TEXT="$PROMPT"
    SHOWN="${CUR:-$BASE}"
    while :; do
      if [ "$3" = ask ]; then
        VALUE="$(ask_budget "$TEXT" "$SHOWN")" || { echo "Без змін"; exit 0; }
        SHOWN="$VALUE"
      fi
      # «1 200 €» → 1200; пробіли (зокрема нерозривні) і знак євро прибираємо, решта має бути числом
      VALUE="$(printf '%s' "$VALUE" | sed -e 's/€//g' -e $'s/\xc2\xa0//g' -e 's/[[:space:]]//g')"
      if [ -z "$VALUE" ] || [ "$VALUE" = default ]; then VALUE=""; break; fi
      if printf '%s' "$VALUE" | grep -Eq '^[1-9][0-9]{2,4}$' && [ "$VALUE" -le 10000 ]; then break; fi
      [ "$3" = ask ] || { echo "Бюджет має бути цілим числом від 100 до 10000 (€) або default" >&2; exit 2; }
      TEXT="⚠️ «$SHOWN» не підходить.
$PROMPT"
    done
    save_setting "$KEY" "$VALUE"
    echo "Бюджет · $NAME: до ${VALUE:-$BASE (типовий)} € — діє з наступного прогону"
    ;;
  bot)
    # Ті самі функції (unload, is_loaded…), але для агента бота; агента прогонів ця гілка не торкається
    LABEL="com.rentagent.bot"
    PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
    case "${2:-}" in
      install) start_bot; echo "Бот встановлено й запущено. Лог: $DIR/data/logs/bot.log" ;;
      restart)
        [ -f "$PLIST" ] || { echo "Бот не встановлено: bash scripts/schedule.sh bot install" >&2; exit 1; }
        start_bot; echo "Бот перезапущено" ;;
      stop)
        unload
        launchctl disable "$DOMAIN/$LABEL"
        echo "Бот зупинено (діє й після перезавантаження). Запустити: bash scripts/schedule.sh bot restart" ;;
      status)
        if is_loaded; then
          INFO="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null)"
          PID="$(printf '%s\n' "$INFO" | sed -n 's/^[[:space:]]*pid = \([0-9]*\)/\1/p' | head -1)"
          CODE="$(printf '%s\n' "$INFO" | sed -n 's/^[[:space:]]*last exit code = \(.*\)/\1/p' | head -1)"
          echo "Бот: $([ -n "$PID" ] && echo "працює, PID $PID" || echo "завантажено, але процес не працює")"
          echo "Код виходу попереднього запуску: ${CODE:-—}"
        elif [ -f "$PLIST" ]; then echo "Бот: зупинено"
        else echo "Бот: не встановлено"
        fi
        ;;
      uninstall)
        unload
        launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
        rm -f "$PLIST"
        echo "Бота видалено. Оцінки й посилання далі забирають плагін і прогони" ;;
      *) echo "Використання: schedule.sh bot install|restart|stop|status|uninstall" >&2; exit 2 ;;
    esac
    ;;
  *)
    sed -n '2,19p' "$0"; exit 1 ;;
esac
