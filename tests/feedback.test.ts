import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../src/db.ts';
import { feedbackReport } from '../src/feedback.ts';
import { Menu } from '../src/menu.ts';
import { TelegramNotifier, voteKeyboard } from '../src/telegram.ts';
import { currentChatId, rememberChatId, resolveChats, type TelegramApi } from '../src/telegram-api.ts';
import { collectUpdates } from '../src/updates.ts';

// Файл лише читається й кладеться у форму — вміст не важливий
const PHOTO = fileURLToPath(import.meta.url);

const press = (update_id: number, data: string, over: Record<string, unknown> = {}) => ({
  update_id,
  callback_query: { id: `q${update_id}`, from: { id: 7 }, data, message: { message_id: 50, chat: { id: -100 } }, ...over },
});
const data = (vote: 0 | 1, key = 'bazos:1') => voteKeyboard(key).inline_keyboard[0][vote].callback_data;

let db: Db;
beforeEach(() => {
  db = new Db(':memory:');
  db.insertSummary({ source: 'bazos', id: '1', url: 'https://x/1', title: 'Byt', price: 600, priceText: '600 €', location: '', date: null, isTop: false }, 'new');
});
afterEach(() => vi.unstubAllGlobals());

/** Фейковий Telegram: віддає оновлення з offset, пам'ятає решту викликів. */
function api(updates: { update_id: number }[], fail: string[] = []) {
  const calls: { method: string; body: Record<string, any> }[] = [];
  const call: TelegramApi = async (method, raw) => {
    const body = raw as Record<string, any>;
    calls.push({ method, body });
    if (fail.includes(method)) throw new Error('query is too old');
    return method === 'getUpdates' ? updates.filter((u) => u.update_id >= ((body.offset as number) ?? 0)) : true;
  };
  return { call, calls };
}

/** Як у плагіні й прогоні; чат — група, тож меню тут не діє. */
const collectFeedback = async (call: TelegramApi, db: Db, chatId: string) => {
  const menu = new Menu({ api: call, db, chatId, root: '/nowhere', dataDir: '/nowhere', schedule: async () => ({ ok: false, text: '' }) });
  return (await collectUpdates({ api: call, db, chats: resolveChats(db, { TELEGRAM_CHAT_ID: chatId })!, menu, log: () => {} })).votes;
};

describe('збір оцінок 👍/👎', () => {
  it('зберігає оцінку зі знімком оголошення, підтверджує й показує на кнопці; вдруге не обробляє', async () => {
    const tg = api([press(10, data(0))]);
    expect(await collectFeedback(tg.call, db, '-100')).toBe(1);
    expect(db.votes()).toMatchObject([{ source: 'bazos', id: '1', vote: 1, title: 'Byt', url: 'https://x/1', price: 600 }]);
    expect(tg.calls.map((c) => c.method)).toEqual(['getUpdates', 'answerCallbackQuery', 'editMessageReplyMarkup', 'getUpdates']);
    expect(tg.calls[2].body.reply_markup.inline_keyboard[0][0].text).toContain('1');
    expect(db.getMeta('telegram:offset')).toBe('11');
    expect(await collectFeedback(tg.call, db, '-100')).toBe(0);
  });
  it('передумав → остання оцінка; інша людина в групі рахується окремо', async () => {
    await collectFeedback(api([press(1, data(0)), press(2, data(1)), press(3, data(1), { from: { id: 8 } })]).call, db, '-100');
    expect(db.votes().map((v) => v.vote)).toEqual([-1, -1]);
    expect(db.voteCounts('bazos', '1')).toEqual({ up: 0, down: 2 });
  });
  it('запізніле підтвердження й незмінена клавіатура — не помилка', async () => {
    const tg = api([press(1, data(0))], ['answerCallbackQuery', 'editMessageReplyMarkup']);
    expect(await collectFeedback(tg.call, db, '-100')).toBe(1);
  });
  it('чужий чат і сміття ігноруються, але чергу не блокують', async () => {
    const other = press(1, data(0), { message: { message_id: 1, chat: { id: 999 } } });
    expect(await collectFeedback(api([other, press(2, 'щось'), press(3, 'v:5:bazos:1')]).call, db, '-100')).toBe(0);
    expect(db.votes()).toEqual([]);
    expect(db.getMeta('telegram:offset')).toBe('4');
  });
  it('оцінка переживає видалення оголошення; звіт показує обидві групи', async () => {
    await collectFeedback(api([press(1, data(1))]).call, db, '-100');
    db.remove('bazos', '1');
    expect(feedbackReport(db.votes())).toContain('👎');
    expect(feedbackReport(db.votes())).toContain('https://x/1');
    expect(feedbackReport([])).toContain('Оцінок ще немає');
  });
  it('callback_data вміщується в 64 байти; задовгий ключ → без кнопок', () => {
    expect(Buffer.byteLength(data(1, 'nehnutelnosti:JufmfeiAC6d'))).toBeLessThanOrEqual(64);
  });
});

describe('посилання з чату', () => {
  const msg = (update_id: number, text: string, over: Record<string, unknown> = {}) => ({
    update_id, message: { message_id: 70 + update_id, chat: { id: -100 }, from: { is_bot: false }, text, ...over },
  });
  const queued = () => db.dueLinks().map((l) => [l.source, l.id, l.url, l.message_id]);

  it('розпізнає всі три сайти, прибирає query, бере без https і з text_link', async () => {
    const tg = api([
      msg(1, 'глянь https://reality.bazos.sk/inzerat/123/byt.php?utm=1, і nehnutelnosti.sk/detail/JuAb_1/byt'),
      msg(2, 'тут', { entities: [{ type: 'text_link', url: 'https://zoznamrealit.sk/byt-poprad-992002' }] }),
    ]);
    await collectFeedback(tg.call, db, '-100');
    expect(queued()).toEqual([
      ['bazos', '123', 'https://reality.bazos.sk/inzerat/123/byt.php', 71],
      ['nehnutelnosti', 'JuAb_1', 'https://www.nehnutelnosti.sk/detail/JuAb_1/byt', 71],
      ['zoznamrealit', '992002', 'https://www.zoznamrealit.sk/byt-poprad-992002', 72],
    ]);
    expect(tg.calls.filter((c) => c.method === 'setMessageReaction')).toHaveLength(2);
  });
  it('чужий чат, боти й текст без посилань ігноруються; інший сайт чи пошук → коротка відповідь', async () => {
    const link = 'https://reality.bazos.sk/inzerat/123/byt.php';
    const tg = api([
      msg(1, link, { chat: { id: 5 } }), msg(2, link, { from: { is_bot: true } }), msg(3, 'привіт. як справи?'),
      msg(4, 'https://evil.sk/reality.bazos.sk/inzerat/1/x.php'), msg(5, 'https://reality.bazos.sk/prenajmu/byt/'),
    ]);
    await collectFeedback(tg.call, db, '-100');
    expect(queued()).toEqual([]);
    expect(tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.reply_parameters.message_id)).toEqual([74, 75]);
  });
  it('те саме оновлення вдруге не дублює запит', async () => {
    const update = msg(1, 'https://reality.bazos.sk/inzerat/123/byt.php');
    await collectFeedback(api([update]).call, db, '-100');
    db.setMeta('telegram:offset', '0');
    await collectFeedback(api([update]).call, db, '-100');
    expect(queued()).toHaveLength(1);
  });
});

describe('кнопки під альбомом', () => {
  const stub = (failButtons: boolean) => {
    const bodies: { method: string; body: any }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const method = url.split('/').pop()!;
      bodies.push({ method, body: init.body instanceof FormData ? init.body : JSON.parse(init.body as string) });
      if (method === 'sendMessage' && failButtons) return Response.json({ ok: false, description: 'bad' }, { status: 400 });
      return Response.json({ ok: true, result: method === 'sendMediaGroup' ? [{ message_id: 42 }] : { message_id: 43 } });
    });
    return bodies;
  };
  it('окреме повідомлення-відповідь на альбом із двома кнопками', async () => {
    const bodies = stub(false);
    await new TelegramNotifier('t', 'c').sendListing('підпис', [PHOTO], { key: 'bazos:1', label: 'Byt · 600 €' });
    expect(bodies.map((b) => b.method)).toEqual(['sendMediaGroup', 'sendMessage']);
    expect(bodies[1].body).toMatchObject({ reply_parameters: { message_id: 42 }, disable_notification: true });
    expect(bodies[1].body.reply_markup.inline_keyboard[0]).toHaveLength(2);
  });
  it('кнопки йдуть одразу за своїм альбомом, навіть якщо в черзі вже чекають інші', async () => {
    const bodies = stub(false);
    const tg = new TelegramNotifier('t', 'c');
    await Promise.all(['1', '2'].map((id) => tg.sendListing(id, [PHOTO], { key: `bazos:${id}`, label: id })));
    expect(bodies.map((b) => b.method)).toEqual(['sendMediaGroup', 'sendMessage', 'sendMediaGroup', 'sendMessage']);
    expect(bodies[1].body.text).toBe('1');
  });
  it('без фото — одне повідомлення з кнопками; відповідь прив\'язана до посилання', async () => {
    const bodies = stub(false);
    const tg = new TelegramNotifier('t', 'c');
    await tg.sendListing('підпис', [], { key: 'bazos:1', label: 'x' }, 9);
    await tg.sendListing('підпис', [PHOTO], undefined, 9);
    expect(bodies.map((b) => b.method)).toEqual(['sendMessage', 'sendMediaGroup']);
    expect(bodies[0].body).toMatchObject({ text: 'підпис', reply_parameters: { message_id: 9 }, reply_markup: expect.anything() });
    expect(JSON.parse(bodies[1].body.get('reply_parameters')).message_id).toBe(9);
  });
  it('група стала супергрупою: той самий виклик іде на новий ID, наступні — одразу туди', async () => {
    const chats: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const id = init.body instanceof FormData ? String(init.body.get('chat_id')) : JSON.parse(init.body as string).chat_id;
      chats.push(id);
      if (id === '-5') return Response.json({ ok: false, description: 'upgraded', parameters: { migrate_to_chat_id: -1005 } }, { status: 400 });
      return Response.json({ ok: true, result: [{ message_id: 1 }] });
    });
    const tg = new TelegramNotifier('t', currentChatId(db, '-5'), (id) => rememberChatId(db, '-5', id));
    // Обидва тіла створено ще зі старим ID
    await Promise.all([tg.sendListing('a', [PHOTO], undefined, 9), tg.sendMessage('b')]);
    expect(chats).toEqual(['-5', '-1005', '-1005']);
    expect(currentChatId(db, '-5')).toBe('-1005');
  });
  it('збій кнопок не робить оголошення ненадісланим', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub(true);
    await expect(new TelegramNotifier('t', 'c').sendListing('підпис', [PHOTO], { key: 'bazos:1', label: 'x' })).resolves.toBeUndefined();
  });
});
