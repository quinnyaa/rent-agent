/**
 * Запасний збирач оновлень із Telegram (оцінки 👍/👎, посилання, меню), коли бот (bot.ts) не працює, і перевірка посилань із
 * чату (links.ts) — її запускає й сам бот, окремим процесом.
 *   npm run feedback              # забрати нове й показати звіт з оцінок
 *   … src/feedback-cli.ts --quiet # без звіту (плагін SwiftBar і бот, scripts/feedback.sh)
 */
import 'dotenv/config';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db } from './db.ts';
import { feedbackReport } from './feedback.ts';
import { LinkChecker, linkOptions, linksLock } from './links.ts';
import { acquireLock, isLocked } from './lock.ts';
import { TelegramNotifier } from './telegram.ts';
import { currentChatId, rememberChatId, telegramApi } from './telegram-api.ts';
import { collectUpdates, updateContext } from './updates.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const quiet = process.argv.includes('--quiet');
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;
const log = (msg: string) => console.log(`${new Date().toLocaleString('uk-UA')} ${msg}`);

// Зайнятий — оновлення забирає бот (або інший запуск); звіт показуємо все одно
const release = acquireLock(join(DATA_DIR, 'feedback.lock'));
if (release || !quiet) {
  const db = new Db(join(DATA_DIR, 'rent.db'));
  try {
    const ctx = release && token ? updateContext(telegramApi(token), db, { root: ROOT, dataDir: DATA_DIR, log }) : null;
    if (ctx) {
      const { votes } = await collectUpdates(ctx);
      if (votes) log(`нових оцінок: ${votes}`);
    }
  } catch (err) {
    console.error(`${new Date().toLocaleString('uk-UA')} оновлення не забрано: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    if (!quiet) console.log(feedbackReport(db.votes()));
    db.close();
    release?.();
  }
}

// Після звільнення feedback.lock: перевірка триває хвилини, а оцінки й нові посилання мають збиратись далі
const releaseLinks = token && chatId ? acquireLock(linksLock(DATA_DIR)) : null;
if (releaseLinks) {
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      releaseLinks();
      process.exit(130);
    });
  }
  const db = new Db(join(DATA_DIR, 'rent.db'));
  try {
    const notifier = new TelegramNotifier(token!, currentChatId(db, chatId!), (id) => rememberChatId(db, chatId!, id));
    const checker = new LinkChecker(db, notifier, linkOptions(DATA_DIR, join(ROOT, 'shortlist.md'), log));
    // Спершу links.lock, потім погляд на run.lock (прогін — навпаки): так на сайти ніколи не йдуть двоє
    await checker.drain(() => !isLocked(join(DATA_DIR, 'run.lock')));
  } catch (err) {
    log(`посилання з чату: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    db.close();
    releaseLinks();
  }
}
