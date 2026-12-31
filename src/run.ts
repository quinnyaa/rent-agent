import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { getCity, withBudget } from './cities.ts';
import { claudeAuthFailed, claudeSucceeded, pinSonnet } from './claude.ts';
import { AUTH_HINT } from './problems.ts';
import { Db } from './db.ts';
import { envInt, intSetting } from './env.ts';
import { sleep } from './http.ts';
import { LinkChecker, linkOptions, linksLock } from './links.ts';
import { acquireLock, isLocked } from './lock.ts';
import { actualModelsLine, log, Runner, TOP_N } from './runner.ts';
import { describeChoice, readSettingsFile, resolveBudget, resolveCityKey, resolveEfforts, resolveModels, resolveSonnetId, resolveTopPrice, settingsFile } from './settings.ts';
import { sources, sourcesFor } from './sources/index.ts';
import { syncDue, syncKey } from './sync.ts';
import { currentChatId, rememberChatId, telegramApi } from './telegram-api.ts';
import { ConsoleNotifier, TelegramNotifier, type Notifier } from './telegram.ts';
import { collectUpdates, updateContext } from './updates.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const SHORTLIST = join(ROOT, 'shortlist.md');

const { values: args } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    limit: { type: 'string' },
    backlog: { type: 'string' },
    top: { type: 'string' },
    model: { type: 'string' },
    'text-model': { type: 'string' },
    city: { type: 'string' },
    digest: { type: 'boolean', default: false },
    recheck: { type: 'string' },
    sync: { type: 'boolean', default: false },
  },
});
const DRY_RUN = args['dry-run']!;
/**
 * Режим «лише підсумок»: підхожі не шлються в Telegram поштучно, а одразу позначаються notified (+ shortlist.md);
 * у Telegram іде тільки підсумок запуску з топ-12 (навіть якщо нового не знайдено). Heartbeat не шлеться.
 */
const DIGEST = args.digest!;
/**
 * `--recheck id1,id2`: ці оголошення з БД проганяються заново (сторінка, текст, фото — без кешу), навіть якщо їх уже
 * немає в пошуку чи вони давно оброблені. Якщо сторінка зникла — видаляються, як завжди.
 */
const RECHECK = new Set((args.recheck ?? '').split(',').map((s) => s.trim()).filter(Boolean));
/**
 * `--sync`: повна звірка БД із сайтом. Після звичайного прогону кожен запис міста, якого не було в пошуку,
 * перевіряється окремо (isAlive); ті, чия сторінка не відкривається, видаляються з БД разом із фото.
 */
const SYNC = args.sync!;
/**
 * Хто запустив прогін — env RUN_TRIGGER від scripts/run.sh: `launchd` (за розкладом) або `manual` (плагін / schedule.sh
 * run-now). Не задано — прогін з терміналу (npm run once тощо). Не CLI-аргумент: parseArgs строгий.
 */
const TRIGGER = process.env.RUN_TRIGGER ?? '';
const SCHEDULED = TRIGGER === 'launchd';
// Хибний --limit — зупинка, а не «без ліміту»: інакше одруківка запускає обробку всієї черги
const LIMIT = args.limit === undefined ? Infinity : intSetting('--limit', args.limit, NaN, 0, Number.MAX_SAFE_INTEGER);
if (Number.isNaN(LIMIT)) {
  console.error('--limit має бути цілим числом ≥ 0');
  process.exit(2);
}
/**
 * `--backlog N`: після звичайної черги взяти до N оголошень зі статусом skipped_initial (поза FIRST_RUN_LIMIT), які є
 * в поточному пошуку, у межах --limit. Типово 0 — кожне витрачає ліміт підписки.
 */
const BACKLOG = args.backlog === undefined ? 0 : intSetting('--backlog', args.backlog, NaN, 0, Number.MAX_SAFE_INTEGER);
if (Number.isNaN(BACKLOG)) {
  console.error('--backlog має бути цілим числом ≥ 0');
  process.exit(2);
}
/** `--top N`: скільки квартир у топі підсумку цього прогону. */
const TOP = args.top === undefined ? TOP_N : intSetting('--top', args.top, NaN, 1, 50);
if (Number.isNaN(TOP)) {
  console.error('--top має бути цілим числом від 1 до 50');
  process.exit(2);
}
/** Моделі тексту й фото: CLI > env > data/settings.env (плагін, schedule.sh model) > типові sonnet / haiku. */
const SETTINGS = readSettingsFile(settingsFile(DATA_DIR));
const MODELS = resolveModels({ cliText: args['text-model'], cliPhoto: args.model, file: SETTINGS });
/** Effort тексту й фото: env > data/settings.env (плагін, schedule.sh effort) > типові max / не задано. */
const EFFORTS = resolveEfforts({ file: SETTINGS });
const SONNET_ID = resolveSonnetId(SETTINGS);
pinSonnet(SONNET_ID);
const MODELS_LINE = describeChoice(MODELS, EFFORTS);
/**
 * Місто пошуку: фільтр bazos, {{city}} у промптах, listings.city. Топ і досилання — лише в межах міста.
 * `--city` > env CITY > data/settings.env CITY (плагін, schedule.sh city) > poprad.
 */
const BASE_CITY = getCity(resolveCityKey({ cli: args.city, file: SETTINGS }));
/** Бюджет «до» саме цього міста (плагін, schedule.sh budget): пошук, {{budget}} у критеріях і топ. Не задано — як у cities.ts. */
const BUDGET = resolveBudget(BASE_CITY.key, SETTINGS);
const CITY = BUDGET === undefined ? BASE_CITY : withBudget(BASE_CITY, BUDGET);
const PHOTO_SCORE_MIN = envInt('PHOTO_SCORE_MIN', 5, 1, 10);
/** Підхожі з оцінкою тексту, нижчою за цю, йдуть одним списком; 1 — усі окремо. */
const NOTIFY_SCORE_MIN = envInt('NOTIFY_SCORE_MIN', 7, 1, 10);
const TOP_PRICE_MAX = resolveTopPrice(BUDGET);
if (BUDGET !== undefined && TOP_PRICE_MAX !== BUDGET) {
  console.warn(`TOP_PRICE_MAX=${TOP_PRICE_MAX} з оточення/.env перекриває в топі бюджет ${BUDGET} € (вибір у плагіні)`);
}
const FIRST_RUN_LIMIT = envInt('FIRST_RUN_LIMIT', 40, 0, 100_000);
const HEARTBEAT_HOUR = envInt('HEARTBEAT_HOUR', 20, 0, 23);

/** Оновлення з чату зазвичай забирає бот (він тримає feedback.lock) або плагін; без них це робить прогін. Збій ні на що не впливає. */
async function pollChat(db: Db, token: string | undefined) {
  const ctx = !DRY_RUN && token ? updateContext(telegramApi(token), db, { root: ROOT, dataDir: DATA_DIR, log }) : null;
  if (!ctx) return;
  const release = acquireLock(join(DATA_DIR, 'feedback.lock'));
  if (!release) return;
  try {
    const { votes } = await collectUpdates(ctx);
    if (votes) log(`нових оцінок 👍/👎: ${votes}`);
  } catch (err) {
    log(`оновлення з чату не забрано: ${(err as Error).message}`);
  } finally {
    release();
  }
}

/** Посилання з чату, які чекали на цей прогін. Помилка тут на сам прогін не впливає. */
async function checkLinks(db: Db, notifier: Notifier) {
  if (DRY_RUN || !(notifier instanceof TelegramNotifier)) return;
  const release = acquireLock(linksLock(DATA_DIR));
  if (!release) return;
  try {
    await new LinkChecker(db, notifier, linkOptions(DATA_DIR, SHORTLIST, log)).drain(() => true);
  } catch (err) {
    log(`посилання з чату: ${(err as Error).message}`);
  } finally {
    release();
  }
}

/**
 * Посилання з чату перевіряє окремий процес (feedback-cli.ts); запити до сайтів мають іти по одному, тож чекаємо, доки він
 * закінчить поточне. Нових він не почне: бачить наш run.lock.
 */
async function waitForLinks() {
  const until = Date.now() + 15 * 60_000;
  if (isLocked(linksLock(DATA_DIR))) log('чекаю, поки перевіряється посилання з чату');
  while (isLocked(linksLock(DATA_DIR)) && Date.now() < until) await sleep(2000);
}

async function main() {
  const release = acquireLock(join(DATA_DIR, 'run.lock'));
  if (!release) {
    log('інший запуск ще працює — виходжу');
    return;
  }
  // Поки прогін не записано в БД, при перериванні досить зняти lock; далі сюди додається запис у runs
  let onInterrupt = (_reason: string) => {};
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      onInterrupt(`перервано (${sig})`);
      release();
      process.exit(130);
    });
  }

  await waitForLinks();
  const db = new Db(join(DATA_DIR, 'rent.db'));
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!DRY_RUN && (!token || !chatId)) log('УВАГА: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID не задано — вивід у консоль');
  const notifier: Notifier = !DRY_RUN && token && chatId ? new TelegramNotifier(token, currentChatId(db, chatId), (id) => rememberChatId(db, chatId, id)) : new ConsoleNotifier();
  const runner = new Runner(db, notifier, {
    city: CITY, sources, dataDir: DATA_DIR, shortlist: SHORTLIST, dryRun: DRY_RUN, digest: DIGEST, recheck: RECHECK,
    models: MODELS, efforts: EFFORTS, photoScoreMin: PHOTO_SCORE_MIN, notifyScoreMin: NOTIFY_SCORE_MIN, topPriceMax: TOP_PRICE_MAX, topN: TOP, budget: BUDGET, firstRunLimit: FIRST_RUN_LIMIT, heartbeatHour: HEARTBEAT_HOUR,
  });
  const interrupted = db.markInterrupted();
  if (interrupted) log(`попередніх прогонів без завершення: ${interrupted} — позначено «перервано»`);
  const runId = db.startRun(CITY.name);
  onInterrupt = (reason) => {
    try {
      db.finishRun(runId, { ...runner.stats, error: [...runner.errors, reason].join('; ') });
    } catch (err) {
      log(`не вдалося записати переривання: ${(err as Error).message}`);
    }
  };
  // Автозвірка раз на добу — лише в планових (launchd) прогонах; ручна --sync працює як раніше
  const autoSync = SCHEDULED && !SYNC && !DRY_RUN && syncDue(db.getMeta(syncKey(CITY.name)));
  // Для плагіна: від цього моменту launchd рахує наступний плановий запуск (ручні прогони таймер не зсувають)
  if (SCHEDULED && !DRY_RUN) db.setMeta('run:last_scheduled', runner.startedAt);
  const how = TRIGGER === 'launchd' ? ', за розкладом' : TRIGGER === 'manual' ? ', вручну' : '';
  log(`старт: ${CITY.name}${BUDGET === undefined ? '' : `, бюджет до ${BUDGET} €`}${how}, моделі: ${MODELS_LINE}${SONNET_ID ? ` (sonnet = ${SONNET_ID})` : ''}${DRY_RUN ? ', dry-run' : ''}${DIGEST ? ', digest' : ''}${SYNC ? ', звірка' : autoSync ? ', звірка (щодобова)' : ''}${Number.isFinite(LIMIT) ? `, ліміт ${LIMIT}` : ''}${BACKLOG ? `, відкладених до ${BACKLOG}` : ''}`);

  let fatal: Error | undefined;
  try {
    if (!DRY_RUN) db.forgetOldRemoved();
    await pollChat(db, token);
    await checkLinks(db, notifier);
    await runner.resendUnsent();
    const left = await runner.processAll(sourcesFor(CITY), LIMIT, BACKLOG);
    if (SYNC || autoSync) await runner.sync();
    await runner.runSummary(left + runner.outcomes.skipped);
    if (runner.pageErrors >= 3) {
      await runner.alert('pages', `${runner.pageErrors} сторінок оголошень не вдалося відкрити/розпарсити — перевір лог`);
    }
    if (claudeAuthFailed()) {
      runner.errors.push('Claude не авторизований');
      await runner.alert('claude-auth', `оголошення не аналізуються. ${AUTH_HINT}`);
      // Для плагіна SwiftBar: тримається, доки якийсь виклик Claude знову не пройде (час першої відмови)
      if (!DRY_RUN && !db.getMeta('claude:auth_failed')) db.setMeta('claude:auth_failed', new Date().toISOString());
    } else if (claudeSucceeded() && !DRY_RUN && db.getMeta('claude:auth_failed')) {
      db.setMeta('claude:auth_failed', '');
    }
    for (const [reason, n] of runner.problems) runner.errors.push(`${reason} ×${n}`);
    if (runner.telegramFailed) runner.errors.push(`Telegram: не надіслано ${runner.telegramFailed}`);
    if (!DIGEST) await runner.heartbeat();
    await pollChat(db, token);
    await checkLinks(db, notifier);
  } catch (err) {
    fatal = err as Error;
    log(`ФАТАЛЬНА ПОМИЛКА: ${fatal.stack ?? fatal.message}`);
    await runner.alert('fatal', `запуск впав: ${fatal.message}`);
  } finally {
    // Після фатальної помилки відправки ще можуть іти — їм потрібна відкрита БД (markNotified)
    await runner.settle();
    const error = [fatal?.message, ...runner.errors].filter(Boolean).join('; ') || undefined;
    db.finishRun(runId, { ...runner.stats, error });
    onInterrupt = () => {};
    db.close();
    release();
  }
  log(`готово: у пошуку ${runner.stats.seen}, нових ${runner.stats.newCount}, підхожих ${runner.stats.matched} (моделі: ${MODELS_LINE}${actualModelsLine() ? `; фактично: ${actualModelsLine()}` : ''})`);
  if (fatal) process.exitCode = 1;
}

await main();
