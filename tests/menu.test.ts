import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoResult, TextResult } from '../src/analyze/schemas.ts';
import { childEnv, isAllowed, scheduleRunner, type ActionResult } from '../src/actions.ts';
import { Db } from '../src/db.ts';
import { acquireLock, isLocked } from '../src/lock.ts';
import { Menu, parseBudget } from '../src/menu.ts';
import { parseSchedule, statusText } from '../src/status.ts';
import { CITIES } from '../src/cities.ts';
import { voteKeyboard } from '../src/telegram.ts';
import { backoffMs, rememberChatId, resolveChats, telegramApi, TelegramError, type TelegramApi } from '../src/telegram-api.ts';
import { collectUpdates, handleUpdates, type Update } from '../src/updates.ts';

const OWNER = 7;
const OLD = '-5';
const ON = 'Стан: увімкнено\nІнтервал: 180 хв (кожні 3 год)\nПроцес: not running\nКод виходу останнього запуску: 0';

let db: Db;
let dataDir: string;
let calls: { method: string; body: any }[];
let commands: string[][];
let offsets: (string | undefined)[];
let status: string;
let answer: ActionResult;
let failing: Record<string, Error>;
let updateId: number;

const api: TelegramApi = async (method, body) => {
  calls.push({ method, body });
  if (failing[method]) throw failing[method];
  return true;
};
/** Пише settings.env, як справжній schedule.sh, і запам'ятовує offset на момент виконання. */
const schedule = async (...args: string[]): Promise<ActionResult> => {
  if (args[0] === 'status') return { ok: true, text: status };
  commands.push(args);
  offsets.push(db.getMeta('telegram:offset'));
  if (answer.ok && args[0] === 'city') writeFileSync(join(dataDir, 'settings.env'), `CITY=${args[1]}\n`);
  return answer;
};
const ctx = (chatId = String(OWNER)) => ({
  api, db, log: () => {}, chats: resolveChats(db, { TELEGRAM_CHAT_ID: chatId, TELEGRAM_OLD_CHAT_ID: OLD })!,
  menu: new Menu({ api, db, chatId, root: dataDir, dataDir, schedule }),
});
const press = (data: string, { from = OWNER, chat = OWNER }: { from?: number; chat?: number } = {}): Update => ({
  update_id: ++updateId, callback_query: { id: `q${updateId}`, from: { id: from }, data, message: { message_id: 50, chat: { id: chat } } },
});
const say = (text: string, { from = OWNER, chat = OWNER }: { from?: number; chat?: number } = {}): Update => ({
  update_id: ++updateId, message: { message_id: 60, chat: { id: chat }, from: { id: from, is_bot: false }, text },
});
const run = (...updates: Update[]) => handleUpdates(ctx(), updates);
const of = (method: string) => calls.filter((c) => c.method === method).map((c) => c.body);
const shown = () => of('editMessageText').at(-1) ?? of('sendMessage').at(-1);
const buttons = (body = shown()) => (body.reply_markup.inline_keyboard as { text: string; callback_data: string }[][]).flat();
const toast = () => of('answerCallbackQuery').at(-1);
const lockRun = () => writeFileSync(join(dataDir, 'run.lock'), String(process.pid));

beforeEach(() => {
  db = new Db(':memory:');
  dataDir = mkdtempSync(join(tmpdir(), 'rent-menu-'));
  [calls, commands, offsets, failing, updateId] = [[], [], [], {}, 100];
  status = ON;
  answer = { ok: true, text: 'Готово' };
});
afterEach(() => vi.unstubAllGlobals());

describe('хто може користуватись меню', () => {
  it('чужий користувач, група й старий чат — мовчання, але offset іде далі', async () => {
    await run(press('m:go:run', { from: 8 }), press('m:go:run', { chat: -100 }), press('m:go:run', { chat: Number(OLD) }), say('/run', { from: 8 }), say('/top', { chat: 8, from: 8 }));
    expect(calls).toEqual([]);
    expect(commands).toEqual([]);
    expect(db.getMeta('telegram:offset')).toBe(String(updateId + 1));
  });
  it('чат — група: меню вимкнене навіть для учасника, оцінки діють', async () => {
    const group = ctx('-100');
    expect(group.chats.owner).toBeNull();
    const got = await handleUpdates(group, [say('/run', { chat: -100 }), press('m:go:run', { chat: -100 }), press('v:1:bazos:1', { chat: -100, from: 9 })]);
    expect(commands).toEqual([]);
    expect(got.votes).toBe(1);
  });
  it('голос зі старої групи: лише власника, і за новим ID супергрупи; клавіатура міняється там, де натиснули', async () => {
    rememberChatId(db, OLD, '-1005');
    const vote = voteKeyboard('bazos:1').inline_keyboard[0][0].callback_data;
    await run(press(vote, { chat: -1005 }), press(vote, { chat: -1005, from: 8 }), press(vote, { chat: -999 }));
    expect(db.votes().map((v) => v.user_id)).toEqual([OWNER]);
    expect(of('editMessageReplyMarkup').map((b) => b.chat_id)).toEqual([-1005]);
  });
  it('посилання зі старої групи не приймається і відповіді туди немає', async () => {
    await run(say('https://reality.bazos.sk/inzerat/123/byt.php', { chat: Number(OLD) }));
    expect(db.dueLinks()).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('порядок offset', () => {
  it('дія: спершу offset, потім виконання', async () => {
    await run(press('m:go:run'));
    expect(commands).toEqual([['run-now']]);
    expect(offsets).toEqual([String(updateId + 1)]);
  });
  it('оцінка: спершу БД — збій запису лишає offset на місці, після трьох спроб оновлення пропускається', async () => {
    const bad = press('v:1:bazos:1');
    const good = press('v:1:bazos:2');
    const real = db.saveVote.bind(db);
    vi.spyOn(db, 'saveVote').mockImplementation((s, id, u, v) => {
      if (id === '1') throw new Error('disk I/O error');
      real(s, id, u, v);
    });
    for (let i = 0; i < 2; i++) {
      await expect(run(bad, good)).rejects.toThrow('disk');
      expect(db.getMeta('telegram:offset')).toBeUndefined();
    }
    expect((await run(bad, good)).votes).toBe(1);
    expect(db.votes().map((v) => v.id)).toEqual(['2']);
  });
  it('збій відповіді в Telegram не зупиняє решту оновлень', async () => {
    failing.sendMessage = new TelegramError('Telegram sendMessage: 500', 500);
    await run(say('/help'), press('v:1:bazos:1'));
    expect(db.votes()).toHaveLength(1);
  });
  it('collectUpdates (плагін, прогін) обробляє й меню — натискання не губиться, поки бот перезапускається', async () => {
    const queue = [[press('m:go:sync')], []];
    const c = ctx();
    await collectUpdates({ ...c, api: async (method, body) => (method === 'getUpdates' ? queue.shift() : api(method, body)) });
    expect(commands).toEqual([['sync']]);
  });
});

describe('білий список дій', () => {
  it('пропускає лише відомі команди з відомими значеннями', () => {
    for (const ok of [['run-now'], ['interval', '180'], ['budget', 'kosice', '750'], ['budget', 'poprad', 'default'], ['model', 'text', 'opus'], ['effort', 'photo', 'default']]) expect(isAllowed(ok), ok.join()).toBe(true);
    for (const no of [['uninstall'], ['bot', 'stop'], ['interval', '5'], ['interval'], ['budget', 'kosice', 'ask'], ['budget', 'kosice', '750; rm'], ['city', 'mikulas'], ['model', 'text', 'gpt'], ['run-now', '--sync'], ['toString'], []]) {
      expect(isAllowed(no), no.join()).toBe(false);
    }
  });
  it('підроблена кнопка до schedule.sh не доходить', async () => {
    await run(press('m:sch:5'), press('m:city:mikulas'), press('m:mod:text:gpt'), press('m:go:uninstall'), press('m:bud:kosice:99999'), press('m:щось'));
    expect(commands).toEqual([]);
    expect(of('answerCallbackQuery')).toHaveLength(6);
    expect(await scheduleRunner('/nowhere')('uninstall')).toMatchObject({ ok: false });
  });
  it('скрипт: код виходу й stderr, без shell і без змінних з .env', async () => {
    const script = join(dataDir, 's.sh');
    writeFileSync(script, 'echo "$1|$2|${TELEGRAM_BOT_TOKEN:-порожньо}"; [ "$1" != interval ] || { echo "відмова" >&2; exit 1; }');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'secret');
    const exec = scheduleRunner(dataDir, script);
    expect(await exec('city', 'kosice')).toEqual({ ok: true, text: 'city|kosice|порожньо' });
    expect(await exec('interval', '60')).toEqual({ ok: false, text: 'відмова' });
    expect(childEnv()).not.toHaveProperty('TELEGRAM_BOT_TOKEN');
    vi.unstubAllEnvs();
  });
});

describe('меню', () => {
  it('команди й кнопки нижньої клавіатури відкривають розділи', async () => {
    for (const [text, part] of [['/top', 'Оберіть місто'], ['🏆 Топ', 'Оберіть місто'], ['/status@my_bot', 'Стан · Poprad'], ['▶️ Запустити', 'Запуск'], ['/sync', 'Запуск'], ['⚙️ Налаштування', 'Налаштування']]) {
      await run(say(text));
      expect(shown().text, text).toContain(part);
    }
    await run(say('/start'));
    expect(shown().reply_markup.keyboard.flat()).toHaveLength(4);
    expect(commands).toEqual([]);
  });
  it('кожна кнопка кожного екрана — до 64 байтів і веде кудись; на кожне натискання є відповідь', async () => {
    const seen = new Set<string>();
    const queue = ['m:set', 'm:top', 'm:st', 'm:run'];
    while (queue.length) {
      const data = queue.pop()!;
      if (seen.has(data)) continue;
      seen.add(data);
      calls = [];
      db.setMeta('bot:run_started', '0');
      await run(press(data));
      expect(of('answerCallbackQuery'), data).toHaveLength(1);
      expect(toast().text ?? '', data).not.toContain('не діє');
      if (of('editMessageText').length) queue.push(...buttons().map((b) => b.callback_data));
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    }
    expect(seen.size).toBeGreaterThan(50);
    expect(commands.every(isAllowed)).toBe(true);
  });
  it('✓ на поточному; вибір міста одразу видно', async () => {
    await run(press('m:city'));
    expect(buttons().filter((b) => b.text.startsWith('✓')).map((b) => b.text)).toEqual(['✓ Poprad']);
    await run(press('m:city:kosice'));
    expect(commands).toEqual([['city', 'kosice']]);
    expect(buttons().filter((b) => b.text.startsWith('✓')).map((b) => b.text)).toEqual(['✓ Košice']);
  });
  it('прогін іде: другий не запускається, розклад не змінюється (і не вимикається)', async () => {
    lockRun();
    await run(press('m:go:run'), press('m:sch:60'), press('m:sch:off'));
    expect(commands).toEqual([]);
    expect(of('answerCallbackQuery').every((b) => b.show_alert)).toBe(true);
  });
  it('плановий прогін ще чекає на мережу (lock немає) — розклад теж не чіпаємо', async () => {
    status = ON.replace('not running', 'running');
    await run(press('m:sch:off'));
    expect(commands).toEqual([]);
  });
  it('подвійне натискання «Запустити» — один прогін', async () => {
    await run(press('m:go:run'), press('m:go:run'));
    expect(commands).toEqual([['run-now']]);
  });
  it('відмова schedule.sh показується замість «готово»', async () => {
    answer = { ok: false, text: 'Зараз іде плановий прогін' };
    await run(press('m:sch:60'));
    expect(toast()).toMatchObject({ text: 'Зараз іде плановий прогін', show_alert: true });
  });
  it('незмінене повідомлення — не помилка; те, що вже не редагується, надсилається заново', async () => {
    failing.editMessageText = new TelegramError('Bad Request: message is not modified', 400);
    await run(press('m:set'));
    expect(of('sendMessage')).toHaveLength(0);
    failing.editMessageText = new TelegramError("Bad Request: message can't be edited", 400);
    await run(press('m:set'));
    expect(of('sendMessage')).toHaveLength(1);
  });
  it('файли: лог документом, відсутній — пояснення', async () => {
    await run(press('m:sl'));
    expect(toast().text).toContain('порожній');
    writeFileSync(join(dataDir, 'shortlist.md'), '# x');
    await run(press('m:sl'));
    expect((of('sendDocument')[0] as FormData).get('document')).toMatchObject({ name: 'shortlist.md' });
  });
});

describe('бюджет', () => {
  it('сума в межах 100–10000, решта — ні', () => {
    expect(['750', '1 200 €', '100', '10000', ' 900€ '].map(parseBudget)).toEqual(['750', '1200', '100', '10000', '900']);
    expect(['99', '10001', '0', '-500', '7.5', '12,5', 'abc', '', '750 або 800', '1e3', '0750'].map(parseBudget)).toEqual(Array(11).fill(null));
  });
  it('«Інша сума»: сміття перепитує, число зберігається для того міста, далі не чекає', async () => {
    await run(press('m:bud:kosice:ask'), say('багато'));
    expect(commands).toEqual([]);
    await run(say('950 €'), say('800'));
    expect(commands).toEqual([['budget', 'kosice', '950']]);
    expect(offsets).toEqual([String(updateId)]);
  });
  it('інше натискання, команда або 10 хвилин скасовують очікування', async () => {
    await run(press('m:bud:kosice:ask'), press('m:set'), say('950'));
    await run(press('m:bud:kosice:ask'), say('/help'), say('950'));
    await run(press('m:bud:kosice:ask'));
    db.setMeta('bot:await_budget', JSON.stringify({ city: 'kosice', until: Date.now() - 1 }));
    await run(say('950'));
    expect(commands).toEqual([]);
  });
});

describe('топ на вимогу', () => {
  const text: TextResult = { verdict: 'yes', score: 8, reasons: [], red_flags: [], extracted: { rooms: 2, furnished: 'yes' }, summary_uk: '' };
  const photo: PhotoResult = { score: 8, renovation: '', kitchen: '', bathroom: '', windows: '', light: '', furniture: '', furnished: 'yes', red_flags: [], photos_look_real: true, summary_uk: '' };
  const add = (id: string, city = 'Košice', price = 600, t: Partial<TextResult> = {}) => {
    db.insertSummary({ source: 'bazos', id, url: `https://x/${id}`, title: `Byt ${id}`, price, priceText: `${price} €`, location: '', date: null, isTop: false }, 'new', city);
    db.saveTextResult('bazos', id, { ...text, ...t });
    db.savePhotoResult('bazos', id, photo);
    db.setStatus('bazos', id, 'notified');
  };
  const finished = (city: string, stats = { seen: 5, newCount: 0, matched: 0 }, error?: string) => db.finishRun(db.startRun(city), { ...stats, error });
  const place = () => (shown().text.match(/^\d+\. /gm) as string[] | null)?.map((l) => parseInt(l)) ?? [];

  it('прогонів ще не було — каже про це й пропонує обрати місто та запустити', async () => {
    finished('Prešov', { seen: 0, newCount: 0, matched: 0 });
    await run(press('m:top:presov'));
    expect(shown().text).toContain('прогонів ще не було');
    expect(buttons().map((b) => b.callback_data)).toEqual(expect.arrayContaining(['m:city', 'm:run']));
  });
  it('топ-10, «показати ще» до 20; лише це місто; top:seen не змінюється; на сайти не ходить', async () => {
    vi.stubGlobal('fetch', () => { throw new Error('мережа'); });
    db.setMeta('top:seen', '["bazos:1"]');
    finished('Košice');
    for (let i = 1; i <= 25; i++) add(String(i));
    add('99', 'Poprad');
    await run(press('m:top:kosice'));
    expect(place()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(shown().text).toContain('станом на');
    expect(shown().text).not.toMatch(/NEW|x\/99/);
    await run(press(buttons().find((b) => b.text.includes('ще 10'))!.callback_data));
    expect(place()).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(db.getMeta('top:seen')).toBe('["bazos:1"]');
  });
  it('бюджет — цього міста; без меблів і дорожчі не показуються', async () => {
    writeFileSync(join(dataDir, 'settings.env'), 'CITY=poprad\nBUDGET_KOSICE=650\nBUDGET_POPRAD=2000\n');
    finished('Košice');
    add('1');
    add('2', 'Košice', 700);
    add('3', 'Košice', 600, { extracted: { furnished: 'no' } });
    await run(press('m:top:kosice'));
    expect(place()).toEqual([1]);
    expect(shown().text).toContain('до 650 €');
  });
  it('перерваний прогін не рахується: бере останній повний', () => {
    finished('Košice');
    finished('Košice', { seen: 3, newCount: 0, matched: 0 }, 'перервано (SIGTERM)');
    db.startRun('Košice');
    expect(db.lastFullRun('Košice')?.id).toBe(1);
  });
});

describe('стан', () => {
  it('розбирає вивід schedule.sh status', () => {
    expect(parseSchedule(ON)).toEqual({ state: 'on', intervalMin: 180, exitCode: 0, jobRunning: false });
    expect(parseSchedule('Стан: вимкнено')).toMatchObject({ state: 'off', intervalMin: null });
    expect(parseSchedule('Стан: не завантажено (є plist)')).toMatchObject({ state: 'missing' });
  });
  it('наступний — від останнього планового або завантаження агента; помилка й вхід у Claude видно', () => {
    const now = new Date(2026, 11, 27, 12, 0);
    const at = (h: number) => new Date(2026, 11, 27, h, 0).toISOString();
    db.finishRun(db.startRun('Košice'), { seen: 5, newCount: 1, matched: 1, error: 'bazos <пошук>' });
    db.setMeta('run:last_scheduled', at(8));
    writeFileSync(join(dataDir, 'schedule.loaded'), at(10));
    db.setMeta('claude:auth_failed', at(9));
    const text = statusText(db, CITIES.kosice, parseSchedule(ON), dataDir, now);
    expect(text).toContain('Наступний: ~13:00');
    expect(text).toContain('bazos &lt;пошук&gt;');
    expect(text).toContain('🔑');
    expect(statusText(db, CITIES.kosice, parseSchedule('Стан: вимкнено'), dataDir, now)).not.toContain('Наступний');
  });
});

describe('lock, пауза, Telegram API', () => {
  it('PID із файлу після перезавантаження дістався чужому процесу → lock застарілий', async () => {
    const other = spawn('/bin/sleep', ['30']);
    const path = join(dataDir, 'feedback.lock');
    try {
      writeFileSync(path, String(other.pid));
      expect(isLocked(path)).toBe(true);
      expect(acquireLock(path)).toBeNull();
      utimesSync(path, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
      expect(isLocked(path)).toBe(false);
      const release = acquireLock(path);
      expect(readFileSync(path, 'utf-8')).toBe(String(process.pid));
      release!();
    } finally {
      other.kill();
    }
  });
  it('у файлі від минулого завантаження — власний PID: бот не чекає сам на себе', () => {
    const path = join(dataDir, 'feedback.lock');
    writeFileSync(path, String(process.pid));
    expect(isLocked(path)).toBe(true);
    utimesSync(path, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    expect(isLocked(path)).toBe(false);
    expect(acquireLock(path)).not.toBeNull();
  });
  it('пауза росте до хвилини; 429 — скільки просить Telegram; хибний токен — рідко', () => {
    expect([1, 2, 3, 10].map((n) => backoffMs(new Error('fetch failed'), n))).toEqual([2000, 4000, 8000, 60_000]);
    expect(backoffMs(new TelegramError('', 429, 9), 1)).toBe(10_000);
    expect(backoffMs(new TelegramError('', 401), 1)).toBe(300_000);
    expect(backoffMs(new TelegramError('', 409), 2)).toBe(4000);
  });
  it('помилка несе статус і retry_after, але не токен', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ ok: false, description: 'Too Many', parameters: { retry_after: 99 } }, { status: 429 }));
    const err = await telegramApi('SECRET')('sendMessage', {}).catch((e) => e);
    expect(err).toMatchObject({ status: 429, retryAfter: 99 });
    expect(String(err)).not.toContain('SECRET');
  });
});
