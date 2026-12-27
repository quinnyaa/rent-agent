/**
 * Збір оцінок 👍/👎 і посилань на оголошення з Telegram; посилання одразу перевіряються (links.ts).
 *   npm run feedback              # забрати нові натискання й показати звіт
 *   … src/feedback-cli.ts --quiet # лише забрати (плагін SwiftBar, scripts/feedback.sh)
 */
import 'dotenv/config';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db } from './db.ts';
import { collectFeedback, currentChatId, feedbackReport, rememberChatId, telegramApi } from './feedback.ts';
import { LinkChecker, linkOptions, linksLock } from './links.ts';
import { acquireLock, isLocked } from './lock.ts';
import { TelegramNotifier } from './telegram.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const quiet = process.argv.includes('--quiet');
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;

const release = acquireLock(join(DATA_DIR, 'feedback.lock'));
if (release) {
  const db = new Db(join(DATA_DIR, 'rent.db'));
  try {
    if (token && chatId) {
      const n = await collectFeedback(telegramApi(token), db, currentChatId(db, chatId));
      if (n) console.log(`${new Date().toLocaleString('uk-UA')} нових оцінок: ${n}`);
    }
  } catch (err) {
    console.error(`${new Date().toLocaleString('uk-UA')} оцінки не забрано: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    if (!quiet) console.log(feedbackReport(db.votes()));
    db.close();
    release();
  }
} else if (!quiet) {
  console.log('Оцінки зараз забирає інший процес — спробуйте за кілька секунд');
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
  const log = (msg: string) => console.log(`${new Date().toLocaleString('uk-UA')} ${msg}`);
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
