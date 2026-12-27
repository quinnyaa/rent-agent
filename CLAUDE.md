# CLAUDE.md

Персональний агент пошуку оренди квартири в Попраді (Словаччина). За розкладом (launchd: щогодини / 3 год / 5 год / раз на добу — обирається в плагіні) обходить пошук на
reality.bazos.sk, nehnutelnosti.sk і zoznamrealit.sk, кожне нове оголошення аналізує через `claude -p` (спершу текст, потім фото), підхожі шле в Telegram
і дописує в `shortlist.md`. Працює локально на macOS користувача, оплата лише через підписку Claude (не API).

Мова проєкту: **українська** — коментарі в коді, логи, повідомлення в Telegram, документація. Оголошення словацькою.
Виняток: **промпти (`prompts/*.md`) і `criteria.md` — англійською** (менше токенів), але текстові поля відповіді моделі
(`reasons`, `summary_uk`, …) мають бути українською — з них збирається повідомлення в Telegram.
Користувацька документація (налаштування, запуск, дебаг, launchd, SwiftBar) — у `README.md` (**англійською** — публічний репозиторій на GitHub). Тут — те, що потрібно для роботи з кодом.

## Стек і команди

Node.js ≥ 22.13, TypeScript (ESM, запуск через `tsx`, без збірки), `node:sqlite` (вбудований), cheerio, sharp, zod, vitest.
Імпорти між файлами — з розширенням `.ts` (`allowImportingTsExtensions`).

```bash
npm test                                  # vitest: парсер на fixtures, логіка, claude.ts з фейковим CLI
npm run typecheck                         # tsc --noEmit
npm run once -- --dry-run --limit 3       # прогін без Telegram (вивід у консоль)
DATA_DIR=/tmp/rent-test npm run once -- --dry-run --limit 3 --model haiku   # окрема БД, не чіпає основну
DATA_DIR=/tmp/rent-test npm run once -- --dry-run --limit 0                 # без викликів Claude: рядок «старт:» з моделями
```

Реальний прогін (`npm run once` без `--dry-run`) шле повідомлення в Telegram і витрачає ліміт підписки —
не запускати без потреби. Для перевірки змін — тести і `--dry-run` з `DATA_DIR`.

## Структура

```
src/run.ts              точка входу: аргументи, налаштування, lock, запис у runs (зокрема «перервано» при SIGINT/SIGTERM)
src/runner.ts           клас Runner: resendUnsent → collect → process → deliver, підсумок, топ-12, алерти, heartbeat (налаштування — через RunnerOptions, тож тестується без мережі)
src/sources/types.ts    SourceAdapter, ListingSummary (картка з пошуку), Listing (повне оголошення)
src/sources/bazos.ts    bazos: парсинг пошуку/деталі (cheerio), isAlive через HEAD (видалене → 301 на /inzeraty/…, redirectTarget)
src/sources/nehnutelnosti.ts  nehnutelnosti.sk: дані з вбудованого JSON (Next.js flight + JSON-LD), не з розмітки; isAlive через GET
src/sources/zoznamrealit.ts  zoznamrealit.sk: розмітка (cheerio); видалене → 301 на головну; isAlive через HEAD
src/sources/index.ts    реєстр джерел (`sources`) і `sourcesFor(city)` — джерела, налаштовані для міста; нове джерело додавати сюди
src/analyze/index.ts    analyzeText / analyzePhotos: підставляє criteria.md і дані в шаблони prompts/*.md
src/analyze/schemas.ts  zod-схеми TextResult / PhotoResult (те, що повертає модель і зберігається в БД як JSON)
src/claude.ts           spawn `claude -p`: семафор CLAUDE_PARALLEL, детект ліміту, extractJson, askJson (1 повтор при невалідному JSON)
src/http.ts             ВСІ запити до сайтів через одну послідовну чергу з паузами (сторінки 2–5 с, фото 0.5–1 с), 1 повтор; лише https і домени з ALLOWED_DOMAINS, стеля розміру відповіді
src/settings.ts         моделі й effort тексту/фото: data/settings.env (KEY=value), білі списки sonnet|opus|haiku і low…max, пріоритет CLI (лише моделі) > env > файл > типове
src/env.ts              intSetting / envInt: цілі числа з env і аргументів у межах, сміття → типове значення з попередженням
src/db.ts               SQLite: таблиці listings, runs, meta; статуси й переходи
src/photos.ts           перші фото (до 15) → data/photos/<source>-<id>/01.jpg… (1024 px, для Telegram); encodeForModel → 768 px base64
src/bot.ts              постійний процес бота (launchd com.rentagent.bot): long polling, тримає data/feedback.lock, запускає перевірку посилань
src/updates.ts          ЄДИНИЙ обробник оновлень Telegram (оцінки, посилання, меню) для бота, плагіна й прогону; порядок offset
src/menu.ts             клас Menu: команди, нижня клавіатура, inline-екрани, дії, топ на вимогу
src/actions.ts          білий список дій → schedule.sh (`scheduleRunner`), чисте оточення дочірніх процесів, startLinkCheck
src/status.ts           «📊 Стан» (те саме, що в плагіні), розбір `schedule.sh status`
src/top.ts              topCandidates / pickTop: відбір і ранжування топу, спільні для прогону й бота
src/telegram-api.ts     telegramApi (один виклик, TelegramError), backoffMs, ID чатів (currentChatId, resolveChats)
src/telegram.ts         TelegramNotifier (одна черга, спільна пауза після 429) / ConsoleNotifier, buildCaption (≤1024 симв.: блок фактів factLines + плюси/мінуси), pickPhotos, rankTop, formatTop
src/shortlist.ts        дописує підхожі в shortlist.md
src/sync.ts             syncGone / syncLine: звірка (перевірка сторінок оголошень, яких немає в пошуку); syncDue — чи пора щодобовій автозвірці
src/feedback.ts         оцінки 👍/👎: приклади для промпта, нагадування, звіт; feedback-cli.ts — `npm run feedback`, а з --quiet — запасний збирач оновлень (плагін) і перевірка посилань
src/links.ts            LinkChecker: відповідь на посилання з чату (з БД або повний аналіз), блок «Не за критеріями», повтори
src/verdict.ts          textRejection / photoRejection: reject_reason, спільні для прогону й посилань
src/dedup.ts            дублікати між сайтами (findTwin) і повторні публікації на тому ж (findRepost): та сама ціна + той самий текст (між сайтами — sameTextAcrossSites)
src/problems.ts         describeProblem: коротка причина помилки для підсумку Telegram; AUTH_HINT
src/lock.ts             data/run.lock з PID; застарілий lock (процес помер або PID дістався молодшому процесу) знімається автоматично
src/backfill-extras.ts  доаналіз старих raw_text → extracted.dishwasher/floor_heating/washing_machine/balcony/parking (npm run backfill:extras), вердикти не чіпає
prompts/system.md       короткий системний промпт замість стандартного Claude Code
prompts/text.md         шаблон аналізу тексту ({{criteria}}, {{description}}, … )
prompts/photos.md       шаблон аналізу фото (фото передаються в повідомленні перед цим текстом)
prompts/taste.md        приклади з оцінок 👍/👎, вставляються в text.md ({{taste}}), лише коли оцінок багато
prompts/extras.md       шаблон для backfill-extras
criteria.md             вимоги користувача до квартири — читається на кожному запуску; особистий, у .gitignore
criteria.example.md     приклад у репозиторії; береться, якщо criteria.md немає (`criteriaFile` в analyze/index.ts)
scripts/run.sh          обгортка прогону: PATH, RUN_TRIGGER (без аргументів і без змінної → launchd), очікування мережі до 60 с,
                        лог у data/logs/YYYY-MM-DD.log, ротація 30 днів
scripts/schedule.sh     керування launchd-агентом com.rentagent.poprad: interval 60|180|300|1440 (без позачергового прогону),
                        enable/disable/status/install/uninstall; run-now і sync — run.sh у фоні повз launchd (RUN_TRIGGER=manual);
                        model text|photo sonnet|opus|haiku і effort text|photo low…max|default — пишуть data/settings.env атомарно
scripts/bot.sh          процес бота; керування — `schedule.sh bot install|restart|stop|status|uninstall`; лог data/logs/bot.log (до 1 МБ + .old)
scripts/feedback.sh     перевіряє посилання з чату, а без бота ще й забирає оновлення; запускають плагін (щохвилини) і бот (data/feedback.lock, data/links.lock)
scripts/claude-login.sh `claude auth login` для кнопки «Увійти в Claude…» у плагіні
scripts/swiftbar/       плагін рядка меню; читає data/rent.db, data/run.lock, data/settings.env, data/schedule.loaded і логи;
                        підменю «Місто», «Бюджет», «Розклад», «Модель тексту», «Effort тексту», «Модель фото», «Effort фото»
.github/                CI (typecheck, тести, npm audit на push/PR) і Dependabot
docs/source-bazos.md    опис розмітки bazos (селектори, URL, пагінація) — звіряти при поломці парсера
docs/source-nehnutelnosti.md  опис nehnutelnosti.sk: robots.txt, формат вбудованих даних, categories, пагінація, фото, видалені
docs/source-zoznamrealit.md  опис zoznamrealit.sk: robots.txt, параметр q, пагінація, картка, сторінка, видалені
docs/prompts/           ТЗ-промпти, якими будувалися частини проєкту (історія, не інструкції)
fixtures/               збережений HTML для тестів парсерів (імена продавців/телефони замінено заглушками — так само робити з новими);
                        nehnutelnosti-* обрізані до вбудованих даних (сторінка важить 0.4–0.8 МБ)
tests/bin/fake-claude.mjs  фейковий `claude` для тестів (підставляється через CLAUDE_BIN)
data/                   (gitignored) rent.db, photos/, logs/, run.lock, settings.env (моделі, effort), schedule.loaded (коли агента завантажено)
```

## Конвеєр обробки одного оголошення (`Runner.process`)

1. `collect`: пошук → нові оголошення в БД (`new`); у старих оновлюється `last_seen`; зміна `price_text` повертає в
   обробку (`status='new'`, `price_changed=1`). У чергу також ідуть `new`/`pending_analysis` з `attempts < 5`.
   Перший запуск для джерела: лише перші `FIRST_RUN_LIMIT`, решта — `skipped_initial` (`--backlog N` бере їх після черг
   усіх джерел, лише ті, що є в пошуку, у межах `--limit`; типово 0 — витрачають ліміт підписки).
   «немає фото» + на картці з'явилась мініатюра (`hasPhoto`) → у чергу ще раз, але лише один (`photo_retry`).
2. `fetchListing` → 404/410 або редирект на пошук (bazos.ts кидає `HttpError(410)` лише для `reality.bazos.sk/inzeraty/…`; інший редирект — `RedirectError`, це не «видалене»)
   = оголошення **видаляється з БД** разом із фото (`removeListing`); інша помилка = `pending_analysis`.
   Якщо на сторінці немає ціни — лишається ціна з картки (інакше наступний пошук бачив би хибну зміну).
   Далі — перевірка на дублікат з іншого сайту чи повторну публікацію (`Runner.duplicate`, див. інваріанти): дублікат далі не йде.
3. Текст: модель з налаштувань (типово `sonnet`), **без роздумів**, effort з налаштувань (типово `max`). `verdict=no` → `rejected`.
4. Без фото → `rejected` («немає фото»).
5. Фото: моделі йдуть перші 15 фото оголошення (`MAX_PHOTOS = 15`, вибір користувача). Якщо ванної чи душа серед них
   немає — модель це зазначає, але бал не знижує; ціна й інші умови з тексту на оцінку фото не впливають (вимоги
   користувача, `prompts/photos.md`). Якщо список URL не змінився, на диску є всі фото й оцінка має поле `furnished` —
   береться попередня оцінка без виклику Claude. Модель для фото — з налаштувань (типово `haiku`). `score < PHOTO_SCORE_MIN` → `rejected`; без меблів (`isUnfurnished`) → `rejected` (`фото N/10: без меблів — …`).
6. `matched` → `deliver` (Telegram + shortlist) → `notified`. Збій Telegram лишає `matched`, наступний запуск дошле
   (`resendUnsent`: усі `matched` міста незалежно від `notified_at`; спершу `isAlive`, `false` → видалення; digest не досилає).

Усі оголошення обробляються через `Promise.all` одночасно; темп задають черга в `http.ts` і семафор у `claude.ts`.

Статуси: `new | pending_analysis | rejected | matched | notified | skipped_initial | gone` (опис у `src/db.ts`).
Оголошення, що не відкриваються (404/410 або 301 на пошук), **видаляються з БД і з `data/photos/`** — і при обробці,
і під час перевірки кандидатів у топ (вимога користувача); `gone` лишився лише для сумісності типу.
`reject_reason` починається з `текст:` / `фото N/10` / `немає фото` — на це спираються SQL-запити в README.
Виняток — дублікати: `текст: дублікат <source>:<id> — …` (відхилений) і `дублікат <source>:<id>` у рядка зі статусом
`notified` (це не причина відмови, а слід, звідки взято оцінки).

## Важливі інваріанти — не ламати

- **Моделі** (`src/settings.ts`): текст `--text-model` > `CLAUDE_TEXT_MODEL` > `TEXT_MODEL` у `<DATA_DIR>/settings.env` > `sonnet`;
  фото `--model` (стара назва) > `CLAUDE_MODEL` > `PHOTO_MODEL` у файлі > `haiku`. Лише `sonnet|opus|haiku`; сміття —
  попередження і наступне джерело. Файл читається на кожному прогоні, пише його плагін / `schedule.sh model` (тимчасовий
  файл + `mv`). Env перекриває вибір у плагіні — тому `CLAUDE_MODEL` у `.env` закоментований; при розбіжності в лозі
  попередження. Зміна моделі фото **не** переоцінює старі
  (кеш фото) — для цього `--recheck` або `UPDATE … SET status='new'`. Рядки `старт:` / `готово:` і підсумок Telegram показують обидві моделі й effort.
- **Effort** (`resolveEfforts`): текст `CLAUDE_TEXT_EFFORT` > `TEXT_EFFORT` у файлі > `max`; фото `CLAUDE_PHOTO_EFFORT` >
  `PHOTO_EFFORT` > не задано (`--effort` не передається, рівень обирає CLI). `default` у `schedule.sh effort` прибирає ключ.
  Усі п'ять рівнів (`low|medium|high|xhigh|max`) приймають усі три моделі (перевірено 2026-12-13). Текст іде без роздумів,
  тож effort на його вартість майже не впливає — не вмикати роздуми заради цього. Старі оцінки фото зміна effort теж не переоцінює.
- **Хто запустив** — env `RUN_TRIGGER` (не CLI-аргумент: `parseArgs` строгий): `launchd` (run.sh без аргументів),
  `manual` (плагін: run-now / sync), порожньо — термінал. Від нього залежать автозвірка і `meta.run:last_scheduled`
  (від нього плагін рахує «Наступний»; ручні прогони таймер launchd не зсувають).
- **launchd без позачергових прогонів:** plist на диску має `RunAtLoad=true` (прогін після входу в систему), але
  `interval`/`enable` завантажують тимчасову копію без `RunAtLoad` (`load_quiet` у schedule.sh; файл мусить мати
  розширення `.plist`, інакше bootstrap падає). StartInterval при bootstrap не спрацьовує — перший запуск через інтервал.
  `interval` відмовляє, поки йде плановий прогін (bootout вбив би його). `install` — як раніше, з прогоном одразу.
- **Тільки підписка.** `childEnv()` у `claude.ts` видаляє `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDECODE`. Є тест.
- **Ліміт підписки:** перший `ClaudeLimitError` ставить глобальний прапорець, далі нові виклики не запускаються;
  оголошення йде в `pending_analysis` **без** збільшення `attempts` (`countAttempt: false`).
- **Вхід у CLI прострочений** (`401 … token has expired`): `ClaudeAuthError` (підклас `ClaudeLimitError`) — поводиться як ліміт
  (спроби не рахуються, нові виклики не стартують), плюс алерт `claude-auth` і `meta.claude:auth_failed` (час першої
  відмови; очищається, коли якийсь виклик знову пройшов) — за цим ключем плагін SwiftBar показує 🔑 і «Увійти в Claude…».
- **Причини відкладення** — `src/problems.ts` (`describeProblem`): кожна помилка сторінки/Claude/фото дає короткий рядок,
  `Runner.problems` їх групує, підсумок у Telegram показує «• причина: N»; ті самі рядки йдуть у `runs.error` (плагін).
  Нове місце, де оголошення лишається `pending_analysis`, має викликати `this.problem(...)`.
- **Ввічливість до сайту:** жодних прямих `fetch` до сайтів повз `http.ts`; запити строго послідовні. Фото в черзі —
  попереду сторінок, що чекають (інакше перша квартира приходить лише після всіх сторінок); паузи не скорочувати.
- **Тільки сайти джерел:** `http.ts` ходить лише по HTTPS на домени з `ALLOWED_DOMAINS` (`bazos.sk`, `nehnutelnosti.sk`, `www.zoznamrealit.sk`,
  фото-CDN `img.unitedclassifieds.sk` — конкретні хости, нічого ширшого; редиректи проходить вручну й
  перевіряє кожну адресу), відповідь обмежена за розміром; порушення — `BlockedError` без повтору. Нове джерело —
  додати домен туди. Числові env читати через `envInt` (`src/env.ts`), не `Number(process.env…)`: NaN мовчки вимикає ліміти.
- **Telegram — одна черга, у фоні:** усі виклики `TelegramNotifier` ідуть по одному, 429 ставить на паузу всю чергу й не
  рахується спробою (стеля очікування — 15 хв на повідомлення). `Runner` відправки не чекає (`background`), щоб паузи не
  гальмували аналіз; `settle()` — перед підсумком і закриттям БД. Тому `markNotified` діє лише на `matched`: поки
  повідомлення чекало, пошук міг повернути оголошення в `new` через нову ціну.
- **Бот і getUpdates:** споживач завжди один — під `data/feedback.lock`. Бот тримає його весь час; плагін і прогін пропускають опитування,
  коли lock зайнятий, і заступають, коли бота немає. Усі троє йдуть через `updates.ts` з однаковим `allowed_updates`: окремий збирач
  зсунув би offset і з'їв чужі натискання. Offset — після кожного оновлення: **оцінки й посилання — спершу БД, потім offset; дії й сума
  бюджету — спершу offset, потім виконання** (інакше падіння + KeepAlive повторювали б прогін). Незбережене оновлення — 3 спроби, далі пропуск.
- **Меню — лише власнику:** чат особистий (`chats.owner`, ID чату = user id) **і** `from.id` збігається; решті — мовчання. `TELEGRAM_CHAT_ID`
  групи → меню вимкнене, оцінки й посилання діють. `TELEGRAM_OLD_CHAT_ID` — попередня група (і її ID після міграції): звідти лише
  оцінки власника, писати туди не можна.
- **Дії з чату — лише `scheduleRunner`** (білий список, без shell); нова дія → рядок в `ALLOWED`. `budget … ask` не додавати — це вікно на Mac.
  Розклад не змінюється, поки йде прогін: `schedule.sh disable` сам цього не перевіряє. Дочірні процеси — з `childEnv()`, не з `process.env`:
  бот пам'ятає `.env` від свого старту. `detached` + `AbandonProcessGroup` — щоб прогін пережив бота (перевірено 2026-12-27).
- **Після зміни коду чи `.env`** — `schedule.sh bot restart`: на відміну від прогонів, бот читає їх лише на старті (`settings.env` — щоразу).
- **Топ на вимогу** — лише з БД, за `lastFullRun` міста (завершений, `seen > 0`, не перерваний); `top:seen` не пише, інакше в підсумку зникли б NEW.
- `callback_data` меню — з префіксом `m:` (оцінки — `v:`), до 64 байтів; нову кнопку обійде тест «кожна кнопка кожного екрана».
- **Група → супергрупа:** ID чату змінюється; `TelegramNotifier` бере новий із `migrate_to_chat_id`, повторює виклик і зберігає в
  `meta.telegram:chat:<старий>`. Чинний ID — лише через `currentChatId`, не напряму з env.
- **Неповний пошук не мовчить:** зібрано < 90% заявленого або досягнуто MAX_PAGES → `warn` у `fetchSearch` (підсумок і
  `runs.error`), знайдене обробляється.
- **Зарезервовані** (`extracted.reserved`, визначає модель, не regex): на вердикт і оцінки не впливають; `🔒` у підписі й
  топі, у топі — після всіх вільних. У старих записах поля немає.
- **Повторна публікація** (той самий сайт, новий ID): `findRepost` — те саме місто, ціна й текст, **і** стара сторінка точно
  зникла (`isAlive === false`). Жива чи невідомо, старих кілька з різною долею, стара `matched` (не надіслана) або
  відхилена за фото → звичайний аналіз. Старий рядок після перенесення вердикту видаляється.
- **Пам'ять про видалені** (`removed`, 60 днів): `Db.remove` зберігає відбиток, ціну й вердикт (`notified`/`rejected`;
  ненадіслані `matched` — ні), `findRepost` бере їх нарівні з живими рядками, але без `isAlive`. Використаний запис
  видаляється (`forgetRemoved`, `remember: false`) — інакше приховав би й іншу квартиру з тим самим текстом.
- **Історія цін** (`price_history`): пишеться в `touch` з першої зміни; переходить до повторної публікації; у підписі й
  топі — `priceTrail` (останні 4 ціни).
- **Поріг** `NOTIFY_SCORE_MIN` (типово 7, оцінка тексту): слабші підхожі йдуть списком (`sendWeak`, перед підсумком), до
  успішної відправки лишаються `matched`. Це спосіб доставки, не відсіювання.
- **Фото ШІ** (`PhotoResult.ai_photos`: yes/maybe/no; у старих записах немає): рядок 🤖 у підписі, значок у топі й списку.
  Не відмова і не штраф у коді; `score`/`furnished` модель рахує за справжніми фото. Гарне світло й ширококутник — не ознака.
- **Бюджет «до» — свій для кожного міста** (вимога користувача): `BUDGET_<МІСТО>` у settings.env (`resolveBudget`, 100–10000),
  пише плагін (вікно osascript) / `schedule.sh budget <місто> <сума|default|ask>`. Діє одразу в трьох місцях: пошук (`withBudget`
  міняє `cenado`/`priceTo`/`cenado-`; нижню межу, не меншу за бюджет, прибирає — інакше 0 оголошень і хибний алерт), `{{budget}}` у
  `criteria.md` (не повертати туди число) і межа топу. Не задано: пошук — за cities.ts, критерії й топ — 800 (`DEFAULT_BUDGET`).
  Типову суму плагін і schedule.sh беруть sed-ом із `cenado` у cities.ts — формат `key: '…'` / `cenado=N` не міняти.
- **Межа топу** `TOP_PRICE_MAX` (env > бюджет міста > 800 €, вимога користувача): порівнюється показана в топі сума — з енергіями, якщо
  відома (`withinPrice`); невідома ціна проходить. На вердикт і окремі повідомлення не впливає.
- **Кнопки 👍/👎** — окрема відповідь на альбом (sendMediaGroup не має reply_markup); її збій не робить оголошення
  ненадісланим. Telegram тримає натискання 24 год; їх одразу забирає бот, а без нього — плагін щохвилини + прогін на початку й у кінці.
  Приймаються з TELEGRAM_CHAT_ID (і від власника — зі старої групи). У dry-run не опитувати (це той самий бот). Оцінки
  нічого не фільтрують. Від 20 оцінених квартир (≥ 5 кожного виду) останні 8+8 ідуть у промпт тексту (`tasteExamples` →
  `prompts/taste.md`): ±1 бал, вердикт — ніколи; заголовків продавця там немає (недовірені дані). Тоді ж підсумок нагадує
  уточнити `criteria.md` — правити його лише за згодою користувача.
- **Посилання з чату** (вимога користувача: відповідь — завжди, навіть якщо не за критеріями): `SourceAdapter.parseLink` → черга
  `link_requests` (у БД — до зсуву offset) → `LinkChecker`. Є в БД з вердиктом — береться звідти, вердикт не міняється, бракує лише
  фото — оцінюються вони; інакше сторінка → текст → фото, причому фото й за `verdict=no`. Запис у БД — після вдалої сторінки.
  Місто нового — з локації (`cityOf`), бюджет — цього міста. На сайти ходить лише один процес: обробник бере `links.lock` і
  дивиться на `run.lock`, прогін — навпаки (`waitForLinks`), порядок не міняти. Під час прогону йдуть лише готові відповіді з БД, решту
  прогін обробляє на початку й у кінці. `listings.requested = 1` — додане за посиланням: `isEmpty` їх не рахує, інакше одне
  посилання скасувало б `FIRST_RUN_LIMIT`. Ліміт Claude — повтор через 30 хв до доби, інші помилки — 3 спроби; у чат — одне попередження.
- **Версія моделі:** справжній ID з `modelUsage` — у лозі й підсумку («фактично: …»). `SONNET_MODEL_ID` у settings.env
  (типово не задано) → `ANTHROPIC_DEFAULT_SONNET_MODEL` дочірнього `claude`. `run.sh` бере `~/.local/bin/claude` першим.
- **Прогони без `finished_at`:** SIGINT/SIGTERM записує «перервано (…)»; старі завислі `markInterrupted` закриває на старті —
  лише під lock і до `startRun`.
- **Дублікати між сайтами — лише безсумнівні** (вимога користувача: «не впевнений — краще надіслати»). `findTwin`:
  інше джерело, те саме місто, та сама ціна (не null) і однаковий `textFingerprint` (літери й цифри тексту без
  контактів і блоку «Parametre:», не коротший за 200 символів), і двійник уже має вердикт. Один із текстів може мати щось
  понад інший (`sameTextAcrossSites`: bazos часто починається з таблиці параметрів), але в коротшому не має бути жодного
  свого слова чи числа, і ≥ 95% його фраз є в довшому; різна площа в «Parametre:» — не дублікат. Повторних публікацій на
  тому ж сайті це послаблення не стосується. Двійників кілька — перевага тому, що підійшов, далі відхиленому за фото. Двійник підійшов →
  `markDuplicateMatch`: оцінки двійника, статус `notified`, **без повідомлення і без shortlist**; двійника відхилено
  за текстом → `rejected` з його причиною; двійника відхилено за фото / без фото / ще не оцінено → звичайний аналіз
  (фото на сайтах можуть різнитись). Claude для дубліката не викликається. `--recheck` перевірку на дублікат оминає.
  Не послаблювати до «схожий заголовок»: одна агенція має різні квартири з однаковим заголовком і ціною.
- **Джерело на місто:** nehnutelnosti працює лише для міст із `nehnutelnostiPath`, zoznamrealit — із `zoznamrealitQuery`
  (зараз лише Попрад) у `src/cities.ts` (`supports(city)`);
  для інших джерело **пропускається** (`sourcesFor` у `run.ts`), а не повертає `[]` — 0 оголошень `collect` вважає
  поломкою і шле алерт `:empty`. `--limit` — спільний бюджет на всі джерела в порядку реєстру (спершу bazos).
  `FIRST_RUN_LIMIT` діє окремо для кожного джерела.
- nehnutelnosti: не додавати `order=` до пошуку і не ходити в `/api/` чи `_rsc` (заборонено robots.txt); якщо сайт
  поставить капчу/челендж — не обходити. `priceText` картки (`600 €/mes.`) не містить нічого змінного — інакше
  кожен прогін давав би `price_changed`. Структуровані параметри (площа, поверх, енергії, опалення, хто здає) йдуть
  у `Listing.description` блоком «Parametre:» перед вільним текстом.
- zoznamrealit: не ходити на `/pdf…` і не додавати `sledovat=` (robots.txt). Незрозумілу адресу сайт перенаправляє на головну:
  для оголошення це «видалене» (410), для пошуку — помилка. Значення «nie» в параметрах не передаємо: сайт ставить його й тоді,
  коли продавець нічого не вказав. Другий `.detail-content__text` — текст сайту про вулицю, не опис.
- `prompts/system.md` каже моделі, що текст і фото оголошення — недовірені дані, не інструкції; не прибирати.
- Виклик `claude`: `--input-format stream-json --output-format stream-json --verbose` (з виводу береться рядок
  `type: result`), `--tools ''`, `--strict-mcp-config`, `--no-session-persistence`, `--permission-mode dontAsk`,
  власний `--system-prompt`. Фото (768 px, base64) ідуть у тому ж повідомленні перед текстом — один хід, без Read
  (з Read було ~17 ходів і в 1.5× дорожче).
- Фото теж `thinking: false` (рішення користувача 2026-12-23): на 10 квартирах haiku з роздумами й без дав різницю ≤ 1 бал.
- Текст — `thinking: false` (env `MAX_THINKING_TOKENS=0`): без роздумів утричі дешевше. Замість роздумів модель
  заповнює `must_have` перед вердиктом; `enforceMustHave` ставить `no`, якщо там є `met: false`.
- `--setting-sources ''` обов'язковий: без нього дочірній `claude` підтягує цей CLAUDE.md (+~3k токенів на кожен виклик).
  У лог пишеться usage кожного виклику (`вхід … (кеш …), вихід …, ходів …, ≈$…`) — по ньому видно витрати.
- **Без меблів — не надсилати** (вимога користувача): обов'язкова вимога в `criteria.md` + `isUnfurnished`
  (`analyze/index.ts`) за структурованими полями моделі: `extracted.furnished = 'no'` (текст, через `enforceMustHave`) або
  `PhotoResult.furnished = 'no'` (усі житлові кімнати на фото порожні — навіть якщо текст каже
  «частково мебльована» чи на кухні є стіл; кухня, техніка й вбудовані шафи — не меблі).
  `partly` і `null` проходять. У топ такі теж не потрапляють, навіть зі статусом `notified`. Старі оцінки фото без поля
  `furnished` з кешу не беруться — фото оцінюються заново.
- **Відсіювання робить лише AI, не код** (вимога користувача): жодних regex-фільтрів за заголовком тощо — краще
  пропустити зайве оголошення, ніж помилково відкинути підхоже. З тієї ж причини в промпті: сумнів → `maybe`, не `no`.
- Після змін у `prompts/text.md` або `criteria.md` — перевірити на оголошеннях з БД, що вердикти не поїхали
  (особливо 1-izbový з окремою кухнею → має проходити; garsónka / кухня в єдиній кімнаті → `no`).
- Відповідь моделі валідується zod; поля `extracted` навмисно «loose» (число/рядок/null). `fit_score` і `best_photos`
  опційні — старі записи в БД їх не мають, код має це терпіти.
- `criteria.md` і `prompts/*.md` читаються на кожному виклику — правки діють без перезапуску. Плейсхолдери `{{name}}`
  мають збігатися з ключами у `fillTemplate` в `analyze/index.ts`.
- Схема БД створюється через `CREATE TABLE IF NOT EXISTS` — міграцій немає. Нову колонку в існуючу БД треба
  додавати явно (`ALTER TABLE`, `addColumn` у db.ts), інакше на реальній `data/rent.db` вона не з'явиться.
- Алерти мають cooldown 6 год на тип (ключ `alert:<key>` у `meta`); heartbeat — раз на добу (`meta.heartbeat`).
  У dry-run ці мітки не записуються.
- Підпис Telegram ≤ 1024 символів (тест).
- Підпис = блок фактів (`factLines`: опалення, підлогове опалення, посудомийка, пральна, меблі, кондиціонер, балкон, поверх, паркування —
  застава, заїзд і термін — завжди, «не вказано» якщо невідомо; тварини/хто здає/історія ціни — лише якщо відомі; другий рядок «🗓 На сайті з …» —
  `posted_date`, якщо є) + плюси/мінуси. При перевищенні ліміту
  скорочуються опис і плюси/мінуси, факти — ніколи. `dishwasher`/`floor_heating`/`washing_machine`/`balcony`/`parking` у старих записах відсутні.
- `PhotoResult.seen` (`dishwasher`/`washing_machine`/`air_conditioning`/`balcony`: `true` або `null`, у старих записах немає) —
  те, що видно на фото. Доповнює текст лише там, де `extracted` дає null: у підписі «є (на фото)», у топі іконка й бонус.
  Якщо текст каже так/ні — вірити тексту.
- `extracted.dishwasher` і `extracted.floor_heating` не впливають на вердикт/оцінку, але в топі кожне дає +2
  (`DISHWASHER_BONUS`, `FLOOR_HEATING_BONUS`, `topScore` у `telegram.ts`).
- Топ — **один спільний з усіх сайтів, до 12 квартир** (`TOP_N`, вимога користувача): `Runner.topMessage` ранжує всіх разом
  (`rankTop`), назва сайту — у рядку квартири. Мовчазний дублікат (`дублікат <source>:<id>`) окремого місця не займає, як і
  схожа квартира з іншого сайту (`looksSameFlat`: ті самі ціна, кімнати, площа й вулиця; лише в топі, рішення користувача); якщо
  сторінка однієї з двох зникла — лишається інша. Підсумок + топ — одне повідомлення; понад 4096 символів — топ окремо (`splitMessage`).
- Топ (`formatTop`) надсилається з `parse_mode: HTML` — увесь текст повідомлення через `escapeHtml`. NEW (жирним) на початку рядка —
  лише при першій появі в топі: `meta.top:seen` — усі, хто колись був у надісланому топі (до 2000 ключів; старий
  `meta.top:last` читається як стартовий список), у dry-run не записується.

## Типові задачі

- **Змінити критерії** — `criteria.md`. Переоцінити: `UPDATE listings SET status='new', attempts=0 WHERE …`.
- **Bazos змінив розмітку** — зберегти свіжий HTML у `fixtures/`, звірити з `docs/source-bazos.md`, полагодити
  `src/sources/bazos.ts`, оновити тести в `tests/bazos.test.ts`.
- **nehnutelnosti змінив формат сторінки** — зберегти свіжу сторінку, звірити з `docs/source-nehnutelnosti.md`
  (дані у `self.__next_f.push` і JSON-LD), полагодити `src/sources/nehnutelnosti.ts`, оновити
  `tests/nehnutelnosti.test.ts`; fixture обрізати до даних і замінити імена/контакти заглушками.
- **zoznamrealit змінив розмітку** — `docs/source-zoznamrealit.md`, `src/sources/zoznamrealit.ts`, `tests/zoznamrealit.test.ts`.
- **Нове джерело** — `src/sources/<name>.ts`, що реалізує `SourceAdapter`, + реєстрація в `src/sources/index.ts`
  + домени сторінок і фото в `ALLOWED_DOMAINS` (`src/http.ts`). Якщо джерело налаштовується не для всіх міст —
  `supports(city)`. `parseLink` розпізнає посилання з чату. `fetchListing` має кидати `HttpError` 404/410 для видалених; `isAlive` повертає `null`, якщо перевірити не вдалося.
- **Фільтр пошуку / нове місто** — `bazosQuery` у `src/cities.ts` (канонічна форма без `rubriky`/`Submit`/`crp`/`kitx`,
  інакше ламаються сторінки 2+) і, за бажання, `nehnutelnostiPath` (шлях із query з адресного рядка, без `page=` і `order=`;
  фільтр користувача — категорії, ціни — не «чистити») та `zoznamrealitQuery`; вибір — `--city <key>` > env `CITY` > `CITY` у `data/settings.env` (плагін, `schedule.sh city`) > poprad (`resolveCityKey`);
  у плагіні — лише міста з `CITY_KEYS` (poprad, kosice, presov), запити плагіна до БД ідуть по обраному місту. Назва міста є в
  кожному повідомленні Telegram (підпис `📍`, підсумок, топ, heartbeat, алерти). `--digest` — без поштучних повідомлень, лише підсумок з топ-12.
  `--recheck id1,id2` — примусово прогнати заново оголошення з БД (без кешу фото), навіть якщо їх немає в пошуку.
  `--sync` — звірка з сайтом (вручну: `npm run sync`, `schedule.sh sync`, кнопка плагіна): після звичайного прогону
  кожен запис міста з `last_seen` < початку прогону перевіряється через `isAlive`; `false` → `removeListing`,
  `true`/`null` → лишається. Не виконується, якщо пошук упав; у dry-run не видаляє. Результат — рядок у підсумку
  Telegram і `meta.sync:last` (JSON `{at, checked, removed, alive, unknown}`, читає плагін).
  **Автозвірка раз на добу** (рішення користувача): плановий прогін (`RUN_TRIGGER=launchd`, не dry-run) робить її сам,
  якщо `syncDue(meta.sync:last)` — звірки не було або вона старша за 24 год. Ручна кнопка лишається і теж оновлює `sync:last`.
  Разовий аналіз міста — сабагент `.claude/agents/rent-city-scan.md`.
- **Новий пункт меню бота** — екран і маршрут у `src/menu.ts`; якщо він щось змінює — команда в `schedule.sh` і в `ALLOWED` (`src/actions.ts`).
- **Нове поле в аналізі** — схема в `schemas.ts` + інструкція в `prompts/*.md` + (за потреби) `buildCaption`.
