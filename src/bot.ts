/**
 * Бот: постійний процес (launchd com.rentagent.bot, scripts/bot.sh), який одразу відповідає на меню, оцінки й посилання.
 * Тримає data/feedback.lock увесь час, тож плагін і прогони самі до getUpdates не ходять.
 * БД відкривається на кожну порцію оновлень, а не назавжди: інакше заміна чи копія data/rent.db розійшлася б із відкритим файлом.
 */
import 'dotenv/config';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startLinkCheck } from './actions.ts';
import { Db } from './db.ts';
import { linksLock } from './links.ts';
import { acquireLock, isLocked } from './lock.ts';
import { COMMANDS } from './menu.ts';
import { runLock } from './status.ts';
import { backoffMs, telegramApi } from './telegram-api.ts';
import { fetchUpdates, handleUpdates, readOffset, updateContext, type UpdateContext } from './updates.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const LOG = join(DATA_DIR, 'logs/bot.log');
const LOG_MAX = 1024 * 1024;
/** Коротко навмисно: якщо з'єднання мовчки зависло, про нове натискання дізнаємось лише після таймауту цього запиту. */
const POLL_S = 25;
const GREETED = 'bot:greeted';

function log(msg: string) {
  mkdirSync(dirname(LOG), { recursive: true });
  // Не більше двох файлів по LOG_MAX
  if ((statSync(LOG, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX) renameSync(LOG, LOG.replace(/\.log$/, '.old.log'));
  appendFileSync(LOG, `${new Date().toLocaleString('uk-UA')} ${msg}\n`);
}

const stop = new AbortController();
const { signal } = stop;
const pause = (ms: number) => sleep(ms, undefined, { signal }).catch(() => undefined);

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token || !process.env.TELEGRAM_CHAT_ID) {
  log('TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID не задано в .env — виходжу');
  process.exit(1);
}
const api = telegramApi(token);

async function withContext<T>(fn: (ctx: UpdateContext) => T | Promise<T>): Promise<T> {
  const db = new Db(join(DATA_DIR, 'rent.db'));
  try {
    return await fn(updateContext(api, db, { root: ROOT, dataDir: DATA_DIR, log })!);
  } finally {
    db.close();
  }
}

/** Команди меню й перше вітання з клавіатурою — раз на чат. */
async function introduce() {
  await withContext(async ({ chats, menu, db }) => {
    if (!chats.owner) return log('TELEGRAM_CHAT_ID — не особистий чат: меню вимкнене, приймаю лише оцінки й посилання');
    await api('setMyCommands', { commands: COMMANDS, scope: { type: 'chat', chat_id: chats.id } });
    if (db.getMeta(GREETED) === chats.id) return;
    await menu.hello();
    db.setMeta(GREETED, chats.id);
  });
}

async function main() {
  let release: (() => void) | null = null;
  // Плагін міг саме забирати оновлення (секунди) або старий бот ще завершується
  for (let i = 0; !signal.aborted && !(release = acquireLock(join(DATA_DIR, 'feedback.lock'))); i++) {
    if (i % 30 === 0) log('feedback.lock зайнятий — чекаю');
    await pause(2000);
  }
  if (!release) return;
  process.on('exit', release);
  log(`старт (PID ${process.pid})`);

  let failures = 0;
  let first = true;
  let introTries = 3;
  while (!signal.aborted) {
    try {
      const offset = await withContext(({ db }) => readOffset(db));
      // Перший запит — без очікування: на натискання, що накопичились, відповідаємо одразу
      const updates = await fetchUpdates(api, offset, first ? 0 : POLL_S, signal);
      first = false;
      if (failures) log(`зв'язок відновлено після ${failures} невдалих спроб`);
      failures = 0;
      const { links, waiting } = await withContext(async (ctx) => ({ ...(await handleUpdates(ctx, updates)), waiting: ctx.db.dueLinks().length }));
      // Нове — одразу; відкладені (ліміт, помилка, йшов прогін) — раз на цикл опитування
      if (links || (waiting && !isLocked(linksLock(DATA_DIR)) && !isLocked(runLock(DATA_DIR)))) startLinkCheck(ROOT);
      if (introTries > 0) {
        introTries--;
        await introduce();
        introTries = 0;
      }
    } catch (err) {
      if (signal.aborted) break;
      // Без мережі (Mac спав) помилок може бути багато — у лог лише перша
      if (failures++ === 0) log(`не вдалося отримати оновлення: ${(err as Error).message} — чекаю і пробую далі`);
      await pause(backoffMs(err, failures));
    }
  }
  log('зупинено');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stop.abort();
    // Якщо саме обробляється натискання — кілька секунд, щоб закінчити
    setTimeout(() => process.exit(0), 4000).unref();
  });
}
await main();
process.exit(0);
