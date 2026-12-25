/**
 * Збір оцінок 👍/👎 з Telegram.
 *   npm run feedback              # забрати нові натискання й показати звіт
 *   … src/feedback-cli.ts --quiet # лише забрати (плагін SwiftBar, scripts/feedback.sh)
 */
import 'dotenv/config';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db } from './db.ts';
import { collectFeedback, feedbackReport, telegramApi } from './feedback.ts';
import { acquireLock } from './lock.ts';

const DATA_DIR = process.env.DATA_DIR || join(fileURLToPath(new URL('../', import.meta.url)), 'data');
const quiet = process.argv.includes('--quiet');
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;

const release = acquireLock(join(DATA_DIR, 'feedback.lock'));
if (release) {
  const db = new Db(join(DATA_DIR, 'rent.db'));
  try {
    if (token && chatId) {
      const n = await collectFeedback(telegramApi(token), db, chatId);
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
