#!/bin/bash
# <xbar.title>rent-agent</xbar.title>
# <xbar.desc>Стан rent-agent (launchd) і кнопки керування</xbar.desc>
# <swiftbar.hideAbout>true</swiftbar.hideAbout>
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
#
# Плагін SwiftBar: значок у рядку меню + меню керування. Оновлюється раз на хвилину (1m у назві).
# Встановлюється як symlink у папку плагінів SwiftBar, тому шлях до репозиторію береться з readlink.
# Сам плагін у мережу не ходить (натискання 👍/👎 і посилання з чату забирає scripts/feedback.sh у фоні); SwiftBar дає мінімальне оточення, тому всі шляхи абсолютні.
set -u

SRC="${BASH_SOURCE[0]}"
while [ -L "$SRC" ]; do
  T="$(/usr/bin/readlink "$SRC")"
  case "$T" in /*) SRC="$T" ;; *) SRC="$(/usr/bin/dirname "$SRC")/$T" ;; esac
done
REPO="$(cd "$(/usr/bin/dirname "$SRC")/../.." && pwd -P)"

LABEL="com.rentagent.poprad"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(/usr/bin/id -u)"
DB="$REPO/data/rent.db"
LOCK="$REPO/data/run.lock"
SCHEDULE="$REPO/scripts/schedule.sh"
TODAY_LOG="$REPO/data/logs/$(/bin/date +%Y-%m-%d).log"
ERR_LOG="$REPO/data/logs/launchd.err.log"
SETTINGS="$REPO/data/settings.env"
LOADED_FILE="$REPO/data/schedule.loaded"

# Пункти без дії SwiftBar малює сірими, як неактивні кнопки. Явний колір (світла,темна тема) це перекриває.
TXT="color=#1D1D1F,#F5F5F7"
DIM="color=#6E6E73,#AEAEB2"
RED="color=#D70015,#FF6961"

# --- Прогін іде? (lock існує і PID живий) ---
RUNNING=0
if [ -f "$LOCK" ]; then
  PID="$(/usr/bin/tr -dc '0-9' < "$LOCK")"
  [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && RUNNING=1
fi

# --- Оцінки 👍/👎 і посилання на оголошення з чату ---
# Telegram тримає натискання лише добу, а прогони бувають раз на кілька днів — тому забираємо щохвилини, у фоні.
# Лише коли бот не працює: він робить те саме сам, і зайвий запуск node щохвилини ні до чого. Питаємо launchd, а не PID
# з data/feedback.lock: після перезавантаження той може дістатись чужому процесу, і оцінки ніхто б не забирав.
# Паралельні запуски розводять data/feedback.lock і data/links.lock.
if [ -s "$DB" ] && ! /bin/launchctl print "$DOMAIN/com.rentagent.bot" 2>/dev/null | /usr/bin/grep -Eq '^[[:space:]]*state = running'; then
  # Вивід перенаправлено повністю: SwiftBar чекає, доки хтось тримає stdout плагіна
  /usr/bin/nohup /bin/bash "$REPO/scripts/feedback.sh" </dev/null >/dev/null 2>&1 &
fi

# --- Стан launchd ---
INFO="$(/bin/launchctl print "$DOMAIN/$LABEL" 2>/dev/null)"
if /bin/launchctl print-disabled "$DOMAIN" 2>/dev/null \
   | /usr/bin/grep -Eq "\"$LABEL\"[[:space:]]*=>[[:space:]]*(disabled|true)"; then
  STATE="вимкнено"
elif [ -n "$INFO" ]; then
  STATE="увімкнено"
else
  STATE="не встановлено"
fi
INTERVAL_SEC=""
EXIT_CODE=""
if [ -n "$INFO" ]; then
  INTERVAL_SEC="$(printf '%s\n' "$INFO" | /usr/bin/sed -n 's/.*run interval = \([0-9]*\) seconds.*/\1/p' | /usr/bin/head -1)"
  EXIT_CODE="$(printf '%s\n' "$INFO" | /usr/bin/sed -n 's/^[[:space:]]*last exit code = \(-*[0-9][0-9]*\).*/\1/p' | /usr/bin/head -1)"
fi
if [ -z "$INTERVAL_SEC" ] && [ -f "$PLIST" ]; then
  INTERVAL_SEC="$(/usr/bin/plutil -extract StartInterval raw "$PLIST" 2>/dev/null)"
fi
INTERVAL_MIN=""
[ -n "$INTERVAL_SEC" ] && INTERVAL_MIN=$((INTERVAL_SEC / 60))
interval_name() {
  case "$1" in
    60) echo "щогодини" ;;
    180) echo "кожні 3 год" ;;
    300) echo "кожні 5 год" ;;
    1440) echo "раз на добу" ;;
    *) echo "кожні $1 хв" ;;
  esac
}
# Коли schedule.sh востаннє завантажив агента (зміна розкладу/увімкнення): від цього моменту launchd рахує інтервал
LOADED_AT=""
[ -f "$LOADED_FILE" ] && LOADED_AT="$(/usr/bin/tr -dc '0-9TZ:.-' < "$LOADED_FILE")"

# --- Моделі й effort (data/settings.env; той самий файл читає run.ts). Лише grep/sed — файл не виконується ---
EFFORTS="low medium high xhigh max"
setting() { # $1 — ключ, $2 — типове, $3 — дозволені значення через пробіл
  local v=""
  [ -f "$SETTINGS" ] && v="$(/usr/bin/sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$SETTINGS" | /usr/bin/tail -1 | /usr/bin/tr -dc 'a-z')"
  [ -n "$v" ] || { echo "$2"; return; }
  case " $3 " in *" $v "*) echo "$v" ;; *) echo "$2" ;; esac
}
TEXT_MODEL="$(setting TEXT_MODEL sonnet "sonnet opus haiku")"
PHOTO_MODEL="$(setting PHOTO_MODEL haiku "sonnet opus haiku")"
TEXT_EFFORT="$(setting TEXT_EFFORT max "$EFFORTS")"
PHOTO_EFFORT="$(setting PHOTO_EFFORT default "$EFFORTS")" # default — run.ts не передає --effort, рівень обирає CLI
# Місто пошуку: ключ як у src/cities.ts; назва — як у listings.city / runs.city (для запитів до БД)
CITY_KEYS="poprad kosice presov mikulas"
CITY="$(setting CITY poprad "$CITY_KEYS")"
city_name() {
  case "$1" in
    kosice) echo "Košice" ;;
    presov) echo "Prešov" ;;
    mikulas) echo "Liptovský Mikuláš" ;;
    *) echo "Poprad" ;;
  esac
}
CITY_NAME="$(city_name "$CITY")"
# Бюджет «до» обраного міста: BUDGET_<МІСТО> у settings.env (межі — як у resolveBudget), інакше cenado з src/cities.ts
BUDGET_BASE="$(/usr/bin/sed -n "/key: '$CITY'/,/cenado=/s/.*cenado=\([0-9]*\).*/\1/p" "$REPO/src/cities.ts")"
BUDGET=""
if [ -f "$SETTINGS" ]; then
  BUDGET="$(/usr/bin/sed -n "s/^BUDGET_$(printf '%s' "$CITY" | /usr/bin/tr 'a-z' 'A-Z')=//p" "$SETTINGS" | /usr/bin/tail -1)"
  case "$BUDGET" in *[!0-9]*|??????*) BUDGET="" ;; esac
  [ -n "$BUDGET" ] && { [ "$BUDGET" -ge 100 ] && [ "$BUDGET" -le 10000 ] || BUDGET=""; }
fi

# --- Дані з БД (одним запитом) ---
# Лише запуски/оголошення обраного міста (CITY у settings.env); інші міста не враховуються.
# Поля: id, початок (HH:MM), сьогодні?, дата, хв тому, тривалість с, завершено?, наступний (HH:MM), наступний у минулому?,
#       запусків сьогодні, нових сьогодні, підхожих сьогодні, всього підхожих,
#       Claude не авторизований з (дд.мм ГГ:ХХ; порожньо — усе гаразд),
#       остання звірка --sync (дд.мм ГГ:ХХ; порожньо — ще не було), видалено під час неї, помилка (обрізана)
ROW=""
if [ -s "$DB" ]; then
  # Без -readonly: після закриття БД агентом файлів -wal/-shm немає, а readonly-з'єднання не може їх створити
  ROW="$(/usr/bin/sqlite3 -cmd '.timeout 300' -separator $'\x1f' "$DB" "
    WITH last AS (SELECT * FROM runs WHERE city = '${CITY_NAME}' ORDER BY id DESC LIMIT 1),
         -- Відлік наступного планового: останній прогін launchd (ручні таймер не зсувають) або завантаження агента
         n AS (SELECT max(coalesce((SELECT value FROM meta WHERE key = 'run:last_scheduled'), (SELECT started_at FROM last)),
                          '${LOADED_AT}') AS t),
         today AS (SELECT * FROM runs
                   WHERE city = '${CITY_NAME}' AND started_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', 'localtime', 'start of day', 'utc'))
    SELECT l.id,
           strftime('%H:%M', l.started_at, 'localtime'),
           date(l.started_at, 'localtime') = date('now', 'localtime'),
           strftime('%d.%m', l.started_at, 'localtime'),
           CAST((julianday('now') - julianday(l.started_at)) * 1440 AS INTEGER),
           CAST(round((julianday(l.finished_at) - julianday(l.started_at)) * 86400) AS INTEGER),
           l.finished_at IS NOT NULL,
           CASE WHEN date(n.t, '+${INTERVAL_SEC:-0} seconds', 'localtime') = date('now', 'localtime')
                THEN strftime('%H:%M', n.t, '+${INTERVAL_SEC:-0} seconds', 'localtime')
                ELSE strftime('%d.%m %H:%M', n.t, '+${INTERVAL_SEC:-0} seconds', 'localtime') END,
           datetime(n.t, '+${INTERVAL_SEC:-0} seconds') < datetime('now'),
           (SELECT count(*) FROM today),
           (SELECT coalesce(sum(new_count), 0) FROM today),
           (SELECT coalesce(sum(matched), 0) FROM today),
           (SELECT count(*) FROM listings WHERE status IN ('matched', 'notified') AND city = '${CITY_NAME}'),
           coalesce((SELECT strftime('%d.%m %H:%M', value, 'localtime') FROM meta
                     WHERE key = 'claude:auth_failed' AND value != ''), ''),
           coalesce((SELECT strftime('%d.%m %H:%M', json_extract(value, '$.at'), 'localtime') FROM meta WHERE key = 'sync:last:${CITY_NAME}'), ''),
           coalesce((SELECT json_extract(value, '$.removed') FROM meta WHERE key = 'sync:last:${CITY_NAME}'), ''),
           CASE WHEN length(l.error) > 80 THEN substr(replace(replace(l.error, char(10), ' '), '|', '¦'), 1, 79) || '…'
                ELSE replace(replace(l.error, char(10), ' '), '|', '¦') END
    FROM last l, n;" 2>/dev/null)"
fi
IFS=$'\x1f' read -r R_ID R_START R_IS_TODAY R_DATE R_AGO R_DUR R_DONE R_NEXT R_NEXT_PAST \
  T_RUNS T_NEW T_MATCHED TOTAL_MATCHED AUTH_SINCE SYNC_AT SYNC_REMOVED R_ERR <<< "$ROW"

# --- Значок: ⏳ іде → ⏸ вимкнено → 🔑 Claude не авторизований → ⚠️ помилка → 🏠 гаразд ---
HAS_ERR=0
[ -n "${R_ERR:-}" ] && HAS_ERR=1
[ -n "$EXIT_CODE" ] && [ "$EXIT_CODE" != "0" ] && HAS_ERR=1
# Прогін без finished_at і без живого процесу — впав жорстко
[ -n "${R_ID:-}" ] && [ "${R_DONE:-1}" = "0" ] && [ "$RUNNING" = "0" ] && HAS_ERR=1

if [ "$RUNNING" = "1" ]; then ICON="⏳"
elif [ "$STATE" != "увімкнено" ]; then ICON="⏸"
elif [ -n "${AUTH_SINCE:-}" ]; then ICON="🔑"
elif [ "$HAS_ERR" = "1" ]; then ICON="⚠️"
else ICON="🏠"
fi

fmt_dur() {
  local s="$1"
  if [ -z "$s" ]; then echo "—"
  elif [ "$s" -lt 60 ]; then echo "$s с"
  else echo "$((s / 60)) хв $((s % 60)) с"
  fi
}
fmt_ago() {
  local m="$1"
  if [ "$m" -lt 1 ]; then echo "щойно"
  elif [ "$m" -lt 60 ]; then echo "$m хв тому"
  elif [ "$m" -lt 1440 ]; then echo "$((m / 60)) год $((m % 60)) хв тому"
  else echo "$((m / 1440)) дн тому"
  fi
}

echo "$ICON"
echo "---"

# --- Стан автозапуску: кольорова іконка; клік оновлює меню ---
case "$STATE" in
  увімкнено)
    TITLE="Автозапуск увімкнено"
    [ -n "$INTERVAL_MIN" ] && TITLE="$TITLE · $(interval_name "$INTERVAL_MIN")"
    echo "$TITLE | sfimage=checkmark.circle.fill sfcolor=#34C759 $TXT refresh=true" ;;
  вимкнено)
    echo "Автозапуск вимкнено | sfimage=pause.circle.fill sfcolor=#FF9F0A $TXT refresh=true" ;;
  *)
    echo "Автозапуск не встановлено | sfimage=xmark.circle.fill sfcolor=#8E8E93 $TXT refresh=true" ;;
esac

# --- Останній запуск; подробиці в підменю ---
if [ -z "${R_ID:-}" ]; then
  echo "Ще не запускався | sfimage=moon.zzz $DIM refresh=true"
else
  WHEN="$R_START"
  [ "$R_IS_TODAY" = "1" ] || WHEN="$R_DATE $R_START"
  if [ "$RUNNING" = "1" ] && [ "$R_DONE" = "0" ]; then
    echo "Іде прогін · з $WHEN ($(fmt_ago "$R_AGO")) | sfimage=hourglass sfcolor=#0A84FF $TXT"
  elif [ "$R_DONE" = "0" ]; then
    echo "Останній запуск · $WHEN · перервано | sfimage=xmark.octagon.fill sfcolor=#FF453A $TXT"
  elif [ -n "$R_ERR" ]; then
    echo "Останній запуск · $WHEN · з помилками | sfimage=exclamationmark.triangle.fill sfcolor=#FF9F0A $TXT"
  else
    echo "Останній запуск · $WHEN ($(fmt_ago "$R_AGO")) | sfimage=checkmark.seal.fill sfcolor=#34C759 $TXT"
  fi
  [ "$R_DONE" = "1" ] && echo "--Тривалість: $(fmt_dur "$R_DUR") | sfimage=timer $TXT"
  if [ "$STATE" = "увімкнено" ]; then
    if [ "$R_NEXT_PAST" = "1" ]; then NEXT="незабаром"; else NEXT="~$R_NEXT"; fi
    echo "--Наступний: $NEXT | sfimage=calendar.badge.clock $TXT"
  fi
  echo "-----"
  echo "--Сьогодні: запусків $T_RUNS · нових $T_NEW · підхожих $T_MATCHED | sfimage=sun.max $TXT"
  echo "--Всього підхожих: $TOTAL_MATCHED | sfimage=star.fill sfcolor=#FFCC00 $TXT"
  [ -n "${SYNC_AT:-}" ] && echo "--Остання звірка: $SYNC_AT · видалено ${SYNC_REMOVED:-0} | sfimage=arrow.triangle.2.circlepath $TXT"
fi

# --- Claude не авторизований: прогони нічого не аналізують, доки не увійти; клік відкриває вхід у терміналі ---
if [ -n "${AUTH_SINCE:-}" ]; then
  echo "Claude не авторизований (з $AUTH_SINCE) — оголошення не аналізуються | sfimage=key.fill sfcolor=#FF453A $RED"
  echo "Увійти в Claude… | sfimage=person.badge.key bash=\"$REPO/scripts/claude-login.sh\" terminal=true refresh=true"
fi

# --- Помилки: червоним, клік відкриває лог ---
if [ -n "${R_ERR:-}" ]; then
  ACT=""
  [ -f "$TODAY_LOG" ] && ACT="bash=/usr/bin/open param1=\"$TODAY_LOG\" terminal=false"
  echo "Помилка: $R_ERR | sfimage=exclamationmark.triangle.fill sfcolor=#FF453A $RED emojize=false $ACT"
fi
if [ -n "$EXIT_CODE" ] && [ "$EXIT_CODE" != "0" ]; then
  echo "launchd: код виходу $EXIT_CODE | sfimage=exclamationmark.triangle.fill sfcolor=#FF453A $RED bash=/usr/bin/open param1=\"$ERR_LOG\" terminal=false"
fi

echo "---"
# Ручний запуск — завжди (і з вимкненим автозапуском): schedule.sh run-now запускає run.sh у фоні, повз launchd
if [ "$RUNNING" = "1" ]; then
  echo "Запустити зараз (уже йде) | sfimage=play.fill"
else
  echo "Запустити зараз | sfimage=play.fill bash=/bin/bash param1=\"$SCHEDULE\" param2=run-now terminal=false refresh=true"
fi
# Звірка: звичайний прогін + видалення з БД оголошень, яких уже немає на сайті. Працює і без автозапуску.
if [ "$RUNNING" = "1" ]; then
  echo "Звірити з сайтом (іде прогін) | sfimage=arrow.triangle.2.circlepath"
else
  echo "Звірити з сайтом | sfimage=arrow.triangle.2.circlepath bash=/bin/bash param1=\"$SCHEDULE\" param2=sync terminal=false refresh=true"
fi

# --- Місто: ✓ на поточному; діє з наступного прогону (і планового, і «Запустити зараз») ---
echo "Місто: $CITY_NAME | sfimage=mappin.and.ellipse $TXT"
for C in $CITY_KEYS; do
  if [ "$C" = "$CITY" ]; then echo "--$(city_name "$C") | checked=true $TXT"
  else echo "--$(city_name "$C") | bash=/bin/bash param1=\"$SCHEDULE\" param2=city param3=$C terminal=false refresh=true"
  fi
done
echo "-----"
echo "--Після вибору натисніть «Запустити зараз» — або дочекайтесь планового прогону | $DIM size=11"

# --- Бюджет обраного міста: клік відкриває вікно, куди вписують суму (schedule.sh budget … ask) ---
echo "Бюджет: до ${BUDGET:-$BUDGET_BASE} € | sfimage=eurosign.circle $TXT"
echo "--Вписати суму для $CITY_NAME… | sfimage=pencil bash=/bin/bash param1=\"$SCHEDULE\" param2=budget param3=$CITY param4=ask terminal=false refresh=true"
if [ -n "$BUDGET" ]; then
  echo "--Повернути типовий ($BUDGET_BASE €) | sfimage=arrow.uturn.backward bash=/bin/bash param1=\"$SCHEDULE\" param2=budget param3=$CITY param4=default terminal=false refresh=true"
fi
echo "-----"
echo "--У кожного міста свій бюджет; діє з наступного прогону | $DIM size=11"

# --- Розклад: ✓ на поточному; зміна не запускає прогін. Під час прогону неактивне (перезавантаження агента вбило б його) ---
if [ "$STATE" = "увімкнено" ] && [ -n "$INTERVAL_MIN" ]; then CUR="$INTERVAL_MIN"; else CUR="off"; fi
if [ "$CUR" = "off" ]; then SCHED_NAME="вимкнено"; else SCHED_NAME="$(interval_name "$CUR")"; fi
echo "Розклад: $SCHED_NAME | sfimage=clock $TXT"
for M in 60 180 300 1440 off; do
  ARG="param2=interval param3=$M"
  case "$M" in
    60) NAME="Щогодини" ;;
    180) NAME="Кожні 3 год" ;;
    300) NAME="Кожні 5 год" ;;
    1440) NAME="Раз на добу" ;;
    off) NAME="Вимкнено"; ARG="param2=disable" ;;
  esac
  CHECK=""
  [ "$M" = "$CUR" ] && CHECK="checked=true"
  if [ "$RUNNING" = "1" ] || [ "$M" = "$CUR" ] || { [ "$M" = "off" ] && [ "$STATE" = "не встановлено" ]; }; then
    echo "--$NAME | $CHECK $TXT"
  else
    echo "--$NAME | $CHECK bash=/bin/bash param1=\"$SCHEDULE\" $ARG terminal=false refresh=true"
  fi
done
[ "$RUNNING" = "1" ] && echo "--(іде прогін — змініть після завершення) | $DIM"

# --- Моделі: окремо для тексту й фото, ✓ на поточній; діють з наступного прогону ---
model_menu() { # $1 — заголовок, $2 — text|photo, $3 — поточна
  echo "$1: $3 | sfimage=cpu $TXT"
  for M in sonnet opus haiku; do
    if [ "$M" = "$3" ]; then echo "--$M | checked=true $TXT"
    else echo "--$M | bash=/bin/bash param1=\"$SCHEDULE\" param2=model param3=$2 param4=$M terminal=false refresh=true"
    fi
  done
  echo "-----"
  echo "--opus витрачає ліміт підписки найшвидше, haiku — найповільніше | $DIM size=11"
}
effort_menu() { # $1 — заголовок, $2 — text|photo, $3 — поточний, $4 — пункти, $5 — підказка
  local e name
  name="$3"; [ "$3" = default ] && name="типовий"
  echo "$1: $name | sfimage=gauge $TXT"
  for e in $4; do
    name="$e"; [ "$e" = default ] && name="типовий (обирає Claude CLI)"
    if [ "$e" = "$3" ]; then echo "--$name | checked=true $TXT"
    else echo "--$name | bash=/bin/bash param1=\"$SCHEDULE\" param2=effort param3=$2 param4=$e terminal=false refresh=true"
    fi
  done
  echo "-----"
  echo "--$5 | $DIM size=11"
}
model_menu "Модель тексту" text "$TEXT_MODEL"
effort_menu "Effort тексту" text "$TEXT_EFFORT" "$EFFORTS" "Текст аналізується без роздумів, тож effort тут майже не впливає на витрати"
model_menu "Модель фото" photo "$PHOTO_MODEL"
effort_menu "Effort фото" photo "$PHOTO_EFFORT" "default $EFFORTS" "Що вищий effort, то довше думає модель і швидше витрачається ліміт"

echo "---"
if [ -f "$TODAY_LOG" ]; then
  echo "Лог за сьогодні | sfimage=doc.text bash=/usr/bin/open param1=\"$TODAY_LOG\" terminal=false"
else
  echo "Лог за сьогодні (ще немає) | sfimage=doc.text"
fi
echo "Shortlist | sfimage=star bash=/usr/bin/open param1=\"$REPO/shortlist.md\" terminal=false"
echo "Папка проєкту | sfimage=folder bash=/usr/bin/open param1=\"$REPO\" terminal=false"
